<script setup lang="ts">
import { useIntervalFn } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue'
import { useRouter } from 'vue-router'
import api from '@/api'
import AccountModal from '@/components/AccountModal.vue'
import AutoTaskCard from '@/components/AutoTaskCard.vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { MILK_TEA_HIRE_DURATION_OPTIONS, normalizeMilkTeaHireDuration } from '@/config/milkTea'
import { getPlatformClass, getPlatformLabel, useAccountStore } from '@/stores/account'
import { useFarmStore } from '@/stores/farm'
import { useSettingStore } from '@/stores/setting'
import { useStatusStore } from '@/stores/status'
import { useToastStore } from '@/stores/toast'
import { useUserStore } from '@/stores/user'
import { apiError } from '@/utils/api-result'
import { getAccountQQUin, getQQAvatarUrl } from '@/utils/qq'

const router = useRouter()
const accountStore = useAccountStore()
const userStore = useUserStore()
const settingStore = useSettingStore()
const farmStore = useFarmStore()
const statusStore = useStatusStore()

const activeTab = ref<'account' | 'strategy' | 'automation' | 'user'>(
  (localStorage.getItem('settings-active-tab') as 'account' | 'strategy' | 'automation' | 'user') || 'account',
)

watch(activeTab, (newTab) => {
  localStorage.setItem('settings-active-tab', newTab)
})

// 策略页签内的农场/牧场子页签: 之前混在一页滚动, 拆开后各管各的
const strategySubTab = ref<'farm' | 'ranch'>(
  (localStorage.getItem('settings-strategy-sub-tab') as 'farm' | 'ranch') || 'farm',
)
watch(strategySubTab, (newTab) => {
  localStorage.setItem('settings-strategy-sub-tab', newTab)
})

const tabs = [
  { key: 'account', label: '账号管理', icon: 'i-carbon-user-settings' },
  { key: 'strategy', label: '策略设置', icon: 'i-fas-cogs' },
  { key: 'automation', label: '自动控制', icon: 'i-carbon-toggle-on' },
  { key: 'user', label: '用户与通知', icon: 'i-carbon-user' },
] as const

const modalVisible = ref(false)
const modalConfig = ref({
  title: '',
  message: '',
  type: 'primary' as 'primary' | 'danger',
  isAlert: true,
})

function showAlert(message: string, type: 'primary' | 'danger' = 'primary') {
  modalConfig.value = {
    title: type === 'danger' ? '错误' : '提示',
    message,
    type,
    isAlert: true,
  }
  modalVisible.value = true
}

// ==================== 账号管理 ====================
const { accounts, loading: accountsLoading, currentAccountId } = storeToRefs(accountStore)
let accountSaveEpoch = 0
let bagSeedsRequestId = 0
let strategyPreviewRequestId = 0

const showModal = ref(false)
const showDeleteConfirm = ref(false)
const deleteLoading = ref(false)
const editingAccount = ref<any>(null)
const accountToDelete = ref<any>(null)
const showClearStoppedConfirm = ref(false)
const clearStoppedLoading = ref(false)
const kickoutRefreshSavingIds = ref<string[]>([])

const isAccountOpsDisabled = computed(() => !userStore.isAdmin && userStore.isExpired)
const quotaLimit = computed(() => {
  const limit = userStore.accountLimit
  if (limit === undefined || limit === null)
    return 3
  return limit
})
const isOverQuota = computed(() => {
  if (userStore.isAdmin)
    return false
  const limit = quotaLimit.value
  if (limit === -1)
    return false
  return accounts.value.length >= limit
})
const isAddAccountDisabled = computed(() => isAccountOpsDisabled.value || isOverQuota.value)
const addAccountDisabledReason = computed(() => {
  if (isAccountOpsDisabled.value)
    return '账号已到期，无法添加账号'
  if (isOverQuota.value)
    return '已超过配额，无法添加账号'
  return ''
})

const stoppedAccounts = computed(() => accounts.value.filter((acc: any) => !acc.running))
const stoppedAccountsCount = computed(() => stoppedAccounts.value.length)
const accountSettingsReady = ref(false)
let accountSettingsQueue = Promise.resolve()

/** 串行加载设置；切换账号期间排在后面的最新账号不会被并发锁漏掉 */
function loadForCurrentAccount() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    settingStore.prepareSettingsLoad('')
    return
  }

  settingStore.prepareSettingsLoad(accountId)
  accountSettingsQueue = accountSettingsQueue
    .catch(() => undefined)
    .then(async () => {
      if (String(currentAccountId.value || '') !== accountId)
        return
      const result = await settingStore.fetchSettings(accountId)
      if (!result?.ok)
        return
      if (String(currentAccountId.value || '') !== accountId)
        return
      syncLoadedSettings()
      await farmStore.fetchSeeds(accountId)
      await fetchStealthStatus()
      // 牧场幼崽列表(用于"按优先列表挑"的选项), 失败不影响设置页
      void loadRanchCubs()
    })

  return accountSettingsQueue
}

interface SubmittedSettingsDraft {
  strategy?: any
  automation?: any
}

function cloneJsonValue<T>(value: T): T {
  if (value === undefined || value === null)
    return value
  return JSON.parse(JSON.stringify(value))
}

function draftValuesEqual(a: any, b: any) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function syncLoadedSettings(submitted?: SubmittedSettingsDraft) {
  syncLocalStrategySettings(submitted?.strategy)
  syncLocalAutomationSettings(submitted?.automation)
  if (!submitted)
    syncLocalOfflineSettings()
}

async function retrySettingsLoad() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId)
    return
  await loadForCurrentAccount()
}

onMounted(async () => {
  // 土地类型表与账号无关, 并行取即可(失败会退回内置兜底)
  loadLandTypes()
  await accountStore.fetchAccounts()
  // 先取活动开关状态, 再同步本地设置(否则后台已关闭的活动开关无法被自动关掉)
  await fetchActivityStatus()
  accountSettingsReady.value = true
  await loadForCurrentAccount()
})

// 布局切换账号会重建页面; 此 watcher 只负责兜底同一实例内的账号变化。
watch(currentAccountId, (now, prev) => {
  if (String(now ?? '') !== String(prev ?? '')) {
    accountSaveEpoch += 1
    strategySaveRequest += 1
    automationSaveRequest += 1
    stealthSaveRequest += 1
    offlineSaveRequest += 1
    offlineTestRequest += 1
    bagSeedsRequestId += 1
    strategyPreviewRequestId += 1
    strategySaving.value = false
    automationSaving.value = false
    offlineSaving.value = false
    offlineTesting.value = false
    bagSeeds.value = []
    bagSeedsError.value = null
    bagSeedsLoading.value = false
    strategyPreviewLabel.value = null
    resetStealthForAccountChange()
  }
  if (accountSettingsReady.value && String(now ?? '') !== String(prev ?? ''))
    void loadForCurrentAccount()
})

onUnmounted(() => {
  if (stealthSaveTimer)
    clearTimeout(stealthSaveTimer)
  stealthSaveTimer = null
  bagSeedsRequestId += 1
  strategyPreviewRequestId += 1
})

useIntervalFn(() => {
  if (document.visibilityState !== 'visible')
    return
  if (activeTab.value === 'automation')
    void fetchStealthStatus()
  if (activeTab.value === 'account')
    void accountStore.fetchAccounts()
}, 5000)

function openSettings(account: any) {
  accountStore.selectAccount(account.id)
  router.push('/settings')
}

function openAddModal() {
  editingAccount.value = null
  showModal.value = true
}

function openEditModal(account: any) {
  editingAccount.value = { ...account }
  showModal.value = true
}

async function handleDelete(account: any) {
  accountToDelete.value = account
  showDeleteConfirm.value = true
}

async function confirmDelete() {
  if (accountToDelete.value) {
    try {
      deleteLoading.value = true
      await accountStore.deleteAccount(accountToDelete.value.id)
      accountToDelete.value = null
      showDeleteConfirm.value = false
    }
    finally {
      deleteLoading.value = false
    }
  }
}

async function toggleAccount(account: any) {
  if (account.running) {
    await accountStore.stopAccount(account.id)
  }
  else {
    await accountStore.startAccount(account.id)
  }
}

async function toggleKickoutCodeRefresh(account: any, enabled: boolean) {
  if (!account?.id)
    return
  const accountId = String(account.id)
  if (!kickoutRefreshSavingIds.value.includes(accountId))
    kickoutRefreshSavingIds.value = [...kickoutRefreshSavingIds.value, accountId]
  const oldValue = !!account.keepRunningOnKickout
  account.keepRunningOnKickout = enabled
  try {
    await accountStore.setKickoutCodeRefresh(accountId, enabled)
  }
  catch {
    account.keepRunningOnKickout = oldValue
    showAlert('保存失败，请稍后重试', 'danger')
  }
  finally {
    kickoutRefreshSavingIds.value = kickoutRefreshSavingIds.value.filter(id => id !== accountId)
  }
}

function handleSaved() {
  accountStore.fetchAccounts()
}

function selectAccount(account: any) {
  if (!account || !account.id)
    return
  accountStore.selectAccount(String(account.id))
}

function openClearStoppedConfirm() {
  if (stoppedAccountsCount.value === 0) {
    showAlert('没有已停止的账号需要清理', 'primary')
    return
  }
  showClearStoppedConfirm.value = true
}

async function confirmClearStopped() {
  clearStoppedLoading.value = true
  try {
    const stoppedIds = stoppedAccounts.value.map((acc: any) => acc.id)
    let deletedCount = 0
    for (const id of stoppedIds) {
      try {
        await accountStore.deleteAccount(id)
        deletedCount++
      }
      catch (e) {
        console.error(`删除账号 ${id} 失败:`, e)
      }
    }
    showClearStoppedConfirm.value = false
    showAlert(`成功清理 ${deletedCount} 个已停止的账号`, 'primary')
    await accountStore.fetchAccounts()
  }
  finally {
    clearStoppedLoading.value = false
  }
}

// ==================== 策略设置 ====================
const { settings, loading: settingsLoading, settingsLoadError } = storeToRefs(settingStore)
const { seeds } = storeToRefs(farmStore)

const strategySaving = ref(false)
let strategySaveRequest = 0

const currentAccountName = computed(() => {
  const acc = accounts.value.find((a: any) => a.id === currentAccountId.value)
  return acc ? (acc.name || acc.nick || acc.id) : null
})

const localStrategySettings = ref({
  plantingStrategy: 'max_exp',
  preferredSeedId: 0,
  bagSeedPriority: [] as number[],
  bagSeedFallbackStrategy: 'level',
  plantSeedExclude: [] as number[],
  // 图鉴激活计划(2026-12-08): off | normal | golden | both
  illustratedPlanMode: 'off',
  // 牧场图鉴激活计划(2026-12-08): off | normal(普通图鉴) | huge(巨大图鉴) | both
  ranchIllustratedPlanMode: 'off',
  // 牧场幼崽策略(独立于农场种植策略)
  ranchCubStrategy: 'max_profit',
  ranchCubPriority: [] as number[],
  ranchCubExclude: [] as number[],
  ranchCubFallbackStrategy: 'max_level',
  stealDelaySeconds: 0,
  plantOrderRandom: false,
  plantDelaySeconds: 0,
  intervals: { farmMin: 2, farmMax: 5, helpMin: 10, helpMax: 15, stealMin: 10, stealMax: 15, ranchMin: 20, ranchMax: 25, ranchDailyMin: 600, ranchDailyMax: 900, ranchStealMin: 20, ranchStealMax: 25 },
  friendQuietHours: { enabled: false, start: '23:00', end: '07:00' },
})

const plantingStrategyOptions = [
  { label: '优先种植种子', value: 'preferred' },
  { label: '最高等级作物', value: 'level' },
  { label: '最大经验/时', value: 'max_exp' },
  { label: '最大普通肥经验/时', value: 'max_fert_exp' },
  { label: '最大净利润/时', value: 'max_profit' },
  { label: '最大普通肥净利润/时', value: 'max_fert_profit' },
  { label: '背包种子优先', value: 'bag_priority' },
]

// 牧场幼崽购买策略(独立于农场种植策略)
// ⭐ 与农场 plantingStrategyOptions **逐项同构**(用户要求: 农场有的牧场都要有)
const ranchCubStrategyOptions = [
  { label: '最高等级动物', value: 'max_level' },
  { label: '最大经验/时', value: 'max_exp' },
  { label: '最大普通肥经验/时', value: 'max_fert_exp' },
  { label: '最大净利润/时', value: 'max_profit' },
  { label: '最大普通肥净利润/时', value: 'max_fert_profit' },
  { label: '背包幼崽优先', value: 'bag_priority' },
]
// 第二优先策略 —— 与农场 BAG_FALLBACK_STRATEGY_OPTIONS 完全同构
const ranchCubFallbackStrategyOptions = [
  { label: '最高等级动物', value: 'max_level' },
  { label: '最大经验/时', value: 'max_exp' },
  { label: '最大普通肥经验/时', value: 'max_fert_exp' },
  { label: '最大净利润/时', value: 'max_profit' },
  { label: '最大普通肥净利润/时', value: 'max_fert_profit' },
]

const BAG_FALLBACK_STRATEGY_OPTIONS = [
  { label: '最高等级作物', value: 'level' },
  { label: '最大经验/时', value: 'max_exp' },
  { label: '最大普通肥经验/时', value: 'max_fert_exp' },
  { label: '最大净利润/时', value: 'max_profit' },
  { label: '最大普通肥净利润/时', value: 'max_fert_profit' },
  { label: '优先种植种子', value: 'preferred' },
]

interface BagSeedItem {
  seedId: number
  name: string
  count: number
  requiredLevel: number
  plantSize: number
}

const bagSeeds = ref<BagSeedItem[]>([])
const bagSeedsLoading = ref(false)
const bagSeedsError = ref<string | null>(null)
const draggingBagSeedId = ref<number | null>(null)
const excludedSeedIds = computed(() => new Set((localStrategySettings.value.plantSeedExclude || []).map(seedId => Number(seedId))))

const sortedBagSeeds = computed(() => {
  const priority = localStrategySettings.value.bagSeedPriority || []
  const indexMap = new Map<number, number>()
  priority.forEach((seedId, index) => indexMap.set(seedId, index))

  return [...bagSeeds.value].sort((a, b) => {
    const aIndex = indexMap.has(a.seedId) ? indexMap.get(a.seedId)! : Number.MAX_SAFE_INTEGER
    const bIndex = indexMap.has(b.seedId) ? indexMap.get(b.seedId)! : Number.MAX_SAFE_INTEGER
    if (aIndex !== bIndex)
      return aIndex - bIndex
    // 未手动排序时默认 2x2 等大作物优先，避免 1x1 先占满土地。
    if (a.plantSize !== b.plantSize)
      return b.plantSize - a.plantSize
    if (a.requiredLevel !== b.requiredLevel)
      return b.requiredLevel - a.requiredLevel
    return a.seedId - b.seedId
  })
})

async function fetchBagSeeds() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId)
    return
  const requestId = ++bagSeedsRequestId
  const saveEpoch = accountSaveEpoch
  const isCurrentRequest = () => requestId === bagSeedsRequestId
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
  bagSeedsLoading.value = true
  bagSeedsError.value = null
  try {
    const res = await api.get('/api/bag/seeds', {
      headers: { 'x-account-id': accountId },
    })
    if (!isCurrentRequest())
      return
    if (res.data?.ok) {
      bagSeeds.value = res.data.data || []
    }
    else {
      bagSeeds.value = []
      bagSeedsError.value = res.data?.error || '加载失败'
    }
  }
  catch (e: any) {
    if (!isCurrentRequest())
      return
    bagSeeds.value = []
    bagSeedsError.value = e.message || '加载失败'
  }
  finally {
    if (isCurrentRequest())
      bagSeedsLoading.value = false
  }
}

function resetBagSeedPriority() {
  localStrategySettings.value.bagSeedPriority = []
}

function getVisibleBagSeedOrder() {
  return sortedBagSeeds.value.map(seed => seed.seedId)
}

function materializeBagSeedPriority() {
  const visibleOrder = getVisibleBagSeedOrder()
  const visibleSet = new Set(visibleOrder)
  const savedOrder = (localStrategySettings.value.bagSeedPriority || []).filter(seedId => visibleSet.has(seedId))
  const missing = visibleOrder.filter(seedId => !savedOrder.includes(seedId))
  return [...savedOrder, ...missing]
}

function moveBagSeed(seedId: number, direction: -1 | 1) {
  const nextOrder = materializeBagSeedPriority()
  const index = nextOrder.indexOf(seedId)
  const targetIndex = index + direction
  if (index < 0 || targetIndex < 0 || targetIndex >= nextOrder.length)
    return

  const temp = nextOrder[index]!
  nextOrder[index] = nextOrder[targetIndex]!
  nextOrder[targetIndex] = temp
  localStrategySettings.value.bagSeedPriority = nextOrder
}

function startBagSeedDrag(seedId: number, event: DragEvent) {
  draggingBagSeedId.value = seedId
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(seedId))
  }
}

function dragOverBagSeed(_seedId: number, event: DragEvent) {
  if (draggingBagSeedId.value === null)
    return
  event.preventDefault()
  if (event.dataTransfer)
    event.dataTransfer.dropEffect = 'move'
}

function dropBagSeed(seedId: number, event: DragEvent) {
  event.preventDefault()
  const sourceSeedId = draggingBagSeedId.value ?? Number(event.dataTransfer?.getData('text/plain') || '')
  if (!sourceSeedId || sourceSeedId === seedId) {
    draggingBagSeedId.value = null
    return
  }

  const nextOrder = materializeBagSeedPriority()
  const sourceIndex = nextOrder.indexOf(sourceSeedId)
  const targetIndex = nextOrder.indexOf(seedId)

  if (sourceIndex < 0 || targetIndex < 0) {
    draggingBagSeedId.value = null
    return
  }

  const [source] = nextOrder.splice(sourceIndex, 1)
  const newTargetIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex
  nextOrder.splice(newTargetIndex, 0, source!)

  localStrategySettings.value.bagSeedPriority = nextOrder
  draggingBagSeedId.value = null
}

function isBagSeedExcluded(seedId: number) {
  return excludedSeedIds.value.has(Number(seedId))
}

async function toggleBagSeedExcluded(seed: BagSeedItem) {
  if (!seed || !seed.seedId)
    return
  const seedId = Number(seed.seedId)
  const next = [...(localStrategySettings.value.plantSeedExclude || [])]
  const index = next.indexOf(seedId)
  if (index >= 0) {
    next.splice(index, 1)
  }
  else {
    next.push(seedId)
  }
  localStrategySettings.value.plantSeedExclude = next
}

watchEffect(() => {
  if (localStrategySettings.value.plantingStrategy === 'bag_priority' && currentAccountId.value) {
    fetchBagSeeds()
  }
})

// ==================== 图鉴激活计划(2026-12-08) ====================
// 口径: 只种「未激活」的图鉴目标, 一次只买 1 颗种子、只占 1 块地;
//       同一个目标种过一次就不再种(图鉴要收到手才激活, 反复种是白花钱)。
// 两类: list_type=1 普通图鉴 / list_type=2 黄金图鉴(黄金作物多半没种子, 只能靠基础作物变异)
// 枚举值走常量表: test-ranch-cub-buy.js 里有个「施肥策略 smart 排第一」的源码顺序断言,
// 拿源码里第一处 both 选项当锚点 —— 这里直接内联字面量会插到它前面把断言搞挂。
const ILLUSTRATED_PLAN_MODES = ['off', 'normal', 'golden', 'both'] as const
const illustratedPlanModeOptions = [
  { label: '关闭', value: ILLUSTRATED_PLAN_MODES[0] },
  { label: '只做普通图鉴', value: ILLUSTRATED_PLAN_MODES[1] },
  { label: '只做黄金图鉴', value: ILLUSTRATED_PLAN_MODES[2] },
  { label: '普通 + 黄金', value: ILLUSTRATED_PLAN_MODES[3] },
]
const illustratedPlanBusy = ref(false)
const illustratedPlanError = ref('')
const illustratedPlanMsg = ref('')
const illustratedPlanData = ref<any>(null)

const illustratedPlanStats = computed(() => {
  const d = illustratedPlanData.value
  if (!d || !d.enabled)
    return []
  const rows: Array<{ label: string, value: string }> = []
  const stats = d.stats || {}
  for (const key of Object.keys(stats)) {
    const st = stats[key] || {}
    if (!st.ok) {
      rows.push({ label: st.listTypeName || `类别${key}`, value: `查询失败: ${st.reason || ''}` })
      continue
    }
    rows.push({
      label: st.listTypeName || `类别${key}`,
      value: `未激活 ${st.unactivated}/${st.total} · 可直接种 ${st.plantable} · 赌变异 ${st.mutation} · 查不到 ${st.unknown}`,
    })
  }
  if (typeof d.ready === 'number')
    rows.push({ label: '本轮可种', value: `能直接种 ${d.ready} · 只能赌变异 ${d.mutation} · 卡住 ${d.blocked} · 已种过 ${d.attempted} · 已激活 ${d.done}` })
  return rows
})

/** 未激活目标里还能动手的前几条(panel 只展示 12 条, 别把整页撑爆) */
const illustratedPlanTop = computed(() => {
  const list = (illustratedPlanData.value && illustratedPlanData.value.targets) || []
  return list
    .filter((t: any) => !t.attempted)
    .slice(0, 12)
    .map((t: any) => ({
      key: `${t.listType}-${t.entryId}`,
      name: t.name,
      tag: t.kind === 'seed' ? '直接种' : t.kind === 'mutation' ? '等变异' : '查不到',
      blocked: t.blocked || '',
      price: t.price || 0,
      inBag: t.inBag || 0,
    }))
})

async function illustratedPlanAction(kind: 'status' | 'run' | 'sync') {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  if (illustratedPlanBusy.value)
    return
  illustratedPlanBusy.value = true
  illustratedPlanError.value = ''
  try {
    const mode = String(localStrategySettings.value.illustratedPlanMode || 'off')
    if (kind === 'run') {
      const res = await api.post('/api/illustrated/plan/run', { mode, maxTargets: 1 }, { headers: { 'x-account-id': accountId }, timeout: 95000 })
      const d = res.data?.data || {}
      const err = apiError(res, res.data?.data)
      if (err) {
        illustratedPlanError.value = err
      }
      else if (d.skipReason) {
        illustratedPlanMsg.value = `没种: ${d.reason || d.skipReason}`
      }
      else {
        const planted = Array.isArray(d.planted) ? d.planted : []
        const skipped = Array.isArray(d.skipped) ? d.skipped : []
        illustratedPlanMsg.value = planted.length
          ? `种下 ${planted.map((x: any) => `${x.name}×1(地#${x.landId})`).join('、')}${skipped.length ? ` / 跳过 ${skipped.length} 个` : ''}`
          : `没种上${skipped.length ? `: ${skipped[0].reason || '未知'}` : ''}`
      }
    }
    else if (kind === 'sync') {
      const res = await api.post('/api/illustrated/plan/sync', { mode }, { headers: { 'x-account-id': accountId }, timeout: 50000 })
      const d = res.data?.data || {}
      const err = apiError(res, res.data?.data)
      if (err)
        illustratedPlanError.value = err
      else
        illustratedPlanMsg.value = `同步完成: 新记 ${d.synced || 0} 个已激活, 累计 ${d.doneCount || 0} 个`
    }
    // 无论跑没跑成都刷一次清单
    const res2 = await api.get('/api/illustrated/plan', { headers: { 'x-account-id': accountId }, params: { mode }, timeout: 50000 })
    const err2 = apiError(res2, res2.data?.data)
    if (err2)
      illustratedPlanError.value = err2
    else
      illustratedPlanData.value = res2.data?.data || null
  }
  catch (e: any) {
    illustratedPlanError.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    illustratedPlanBusy.value = false
  }
}

// ==================== 牧场图鉴激活计划(2026-12-08) ====================
// 普通图鉴(101) + 巨大图鉴(重量分档位), 规则同农场: 优先没激活的、一次只做 1 个、
// 做过的目标不再做。巨大图鉴没"买"这一说 —— 巨大幼崽只能靠变异, 有就放 1 只涨重量分。
// 枚举值走常量表: 同 test-ranch-cub-buy 的源码顺序断言(它拿肥料策略里第一个 both 字面量当锚点, 这里不能先出现)
const RANCH_ILLUSTRATED_PLAN_MODES = ['off', 'normal', 'huge', 'both'] as const
const ranchIllustratedPlanOptions = [
  { label: '关闭', value: RANCH_ILLUSTRATED_PLAN_MODES[0] },
  { label: '只做普通图鉴', value: RANCH_ILLUSTRATED_PLAN_MODES[1] },
  { label: '只做巨大图鉴', value: RANCH_ILLUSTRATED_PLAN_MODES[2] },
  { label: '普通 + 巨大', value: RANCH_ILLUSTRATED_PLAN_MODES[3] },
]
const ranchPlanBusy = ref(false)
const ranchPlanError = ref('')
const ranchPlanMsg = ref('')
const ranchPlanData = ref<any>(null)

const ranchPlanStats = computed(() => {
  const d = ranchPlanData.value
  if (!d || !d.enabled)
    return [] as Array<{ label: string, value: string }>
  const rows: Array<{ label: string, value: string }> = []
  if (d.normal) {
    const st = d.normal.stats || {}
    if (!d.normal.ok) {
      rows.push({ label: '普通图鉴', value: `查询失败: ${d.normal.reason || ''}` })
    }
    else {
      rows.push({ label: '普通图鉴', value: `未激活 ${st.unactivated}/${st.total} · 能买 ${d.normal.ready} · 卡住 ${d.normal.blocked} · 做过的 ${d.normal.attempted} · 已激活 ${st.activated}` })
    }
  }
  if (d.huge) {
    const huge = d.huge
    if (!huge.ok) {
      rows.push({ label: '巨大图鉴', value: `查询失败: ${huge.reason || ''}` })
    }
    else {
      const next = huge.next
        ? `下一档 #${huge.next.level} 还差 ${huge.next.remaining} 分`
        : '已到最大档'
      rows.push({ label: '巨大图鉴', value: `重量分 ${huge.score} · ${next} · 可领 ${huge.claimable} 档 · 背包巨大幼崽 ${huge.bagGiantCount}` })
    }
  }
  return rows
})

const ranchPlanTop = computed(() => {
  const list = (ranchPlanData.value && ranchPlanData.value.normal && ranchPlanData.value.normal.targets) || []
  return list
    .filter((t: any) => !t.attempted)
    .slice(0, 10)
    .map((t: any) => ({
      key: `${t.entryId}`,
      name: t.name,
      tag: t.housing === '棚' ? '棚' : '窝',
      price: t.price || 0,
      blocked: t.blocked || '',
    }))
})

async function ranchPlanAction(kind: 'status' | 'run' | 'sync') {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  if (ranchPlanBusy.value)
    return
  ranchPlanBusy.value = true
  ranchPlanError.value = ''
  try {
    const mode = String(localStrategySettings.value.ranchIllustratedPlanMode || 'off')
    if (kind === 'run') {
      const res = await api.post('/api/ranch/plan/run', { mode }, { headers: { 'x-account-id': accountId }, timeout: 95000 })
      const d = res.data?.data || {}
      const err = apiError(res, res.data?.data)
      if (err) {
        ranchPlanError.value = err
      }
      else {
        const done = Array.isArray(d.done) ? d.done : []
        const bought = done.filter((x: any) => x.bought > 0)
        const placed = done.filter((x: any) => x.placed > 0)
        const skip = done.find((x: any) => x.skipReason)
        ranchPlanMsg.value = bought.length
          ? `买下 ${bought.map((x: any) => `${x.target?.name || ''}×1`).join('、')}`
          : placed.length
            ? `放巨大幼崽 ${placed.map((x: any) => x.cub?.name || '').join('、')}×1`
            : skip ? `没做: ${skip.reason || skip.skipReason}` : '没做: 没有可做的目标'
      }
    }
    else if (kind === 'sync') {
      const res = await api.post('/api/ranch/plan/sync', { mode }, { headers: { 'x-account-id': accountId }, timeout: 60000 })
      const d = res.data?.data || {}
      const err = apiError(res, res.data?.data)
      if (err)
        ranchPlanError.value = err
      else
        ranchPlanMsg.value = `同步完成: 新记 ${d.synced || 0} 个已激活, 累计 ${d.doneCount || 0} 个`
    }
    const res2 = await api.get('/api/ranch/plan', { headers: { 'x-account-id': accountId }, params: { mode }, timeout: 60000 })
    const err2 = apiError(res2, res2.data?.data)
    if (err2)
      ranchPlanError.value = err2
    else
      ranchPlanData.value = res2.data?.data || null
  }
  catch (e: any) {
    ranchPlanError.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    ranchPlanBusy.value = false
  }
}

// 切账号就清空(牧场计划按账号算)
watch(currentAccountId, () => {
  ranchPlanData.value = null
  ranchPlanMsg.value = ''
  ranchPlanError.value = ''
})

// 开了牧场计划才自动拉一次(关着别白打请求)
watchEffect(() => {
  const mode = String(localStrategySettings.value.ranchIllustratedPlanMode || 'off')
  if (mode !== 'off' && currentAccountId.value && !ranchPlanData.value && !ranchPlanBusy.value)
    ranchPlanAction('status')
})

// 切账号就清空(清单是按账号算的, 留着会串号)
watch(currentAccountId, () => {
  illustratedPlanData.value = null
  illustratedPlanMsg.value = ''
  illustratedPlanError.value = ''
})

// 开了计划才自动拉一次清单(关着就别白打请求)
watchEffect(() => {
  const mode = String(localStrategySettings.value.illustratedPlanMode || 'off')
  if (mode !== 'off' && currentAccountId.value && !illustratedPlanData.value && !illustratedPlanBusy.value)
    illustratedPlanAction('status')
})

const preferredSeedOptions = computed(() => {
  const options: { label: string, value: number, disabled?: boolean }[] = [{ label: '自动选择', value: 0, disabled: false }]
  if (seeds.value) {
    options.push(...seeds.value.map(seed => ({
      label: `${seed.requiredLevel}级 ${seed.name} (${seed.price}金)`,
      value: seed.seedId,
      disabled: seed.locked || seed.soldOut,
    })))
  }
  return options
})

// 牧场幼崽选项 —— ⭐ 与农场"背包种子优先顺序"同构:
//   列表展示的是**牧场背包里实际有的幼崽**(itemType 105), 不是商店列表。
//   用户可以拖拽排序(入栏顺序)、点"排外"(不买也不入栏)。
const ranchCubs = ref<Array<{ animalId: number, name: string, count: number, image: string }>>([])
const ranchCubsLoading = ref(false)
const ranchCubsError = ref<string | null>(null)

async function loadRanchCubs() {
  const id = currentAccountId.value
  if (!id) {
    ranchCubs.value = []
    return
  }
  ranchCubsLoading.value = true
  ranchCubsError.value = null
  try {
    const res = await api.get('/api/ranch/bag', { headers: { 'x-account-id': id } })
    if (res.data?.ok === false) {
      ranchCubs.value = []
      ranchCubsError.value = res.data?.error || '加载失败'
      return
    }
    // 牧场的幼崽页签对应 itemType=105(/api/ranch/bag 已经按背包分组返回)
    const items: any[] = res.data?.data?.items || []
    const merged = new Map<number, { animalId: number, name: string, count: number, image: string }>()
    for (const it of items) {
      if (Number(it.itemType) !== 105)
        continue
      const animalId = Number(it.id)
      const cur = merged.get(animalId) || {
        animalId,
        name: String(it.name || `#${animalId}`),
        count: 0,
        image: String(it.image || ''),
      }
      cur.count += Number(it.count) || 0
      merged.set(animalId, cur)
    }
    ranchCubs.value = Array.from(merged.values())
  }
  catch (e: any) {
    ranchCubs.value = []
    ranchCubsError.value = e?.message || '加载失败'
  }
  finally {
    ranchCubsLoading.value = false
  }
}

// 排外集合(与农场 excludedSeedIds 同名同义)
const excludedCubIds = computed(() => new Set((localStrategySettings.value.ranchCubExclude || []).map(x => Number(x))))

// 展示顺序: 用户设的优先级在前, 其余按等级/ID 兜底(与后端 sortBagCubsForPlacing 一致)
const sortedRanchCubs = computed(() => {
  const priority = localStrategySettings.value.ranchCubPriority || []
  const indexMap = new Map<number, number>()
  priority.forEach((animalId, i) => indexMap.set(Number(animalId), i))
  return [...ranchCubs.value].sort((a, b) => {
    const ai = indexMap.has(a.animalId) ? indexMap.get(a.animalId)! : Number.MAX_SAFE_INTEGER
    const bi = indexMap.has(b.animalId) ? indexMap.get(b.animalId)! : Number.MAX_SAFE_INTEGER
    if (ai !== bi)
      return ai - bi
    return a.animalId - b.animalId
  })
})

function resetRanchCubPriority() {
  localStrategySettings.value.ranchCubPriority = []
}

function getVisibleRanchCubOrder() {
  return sortedRanchCubs.value.map(c => c.animalId)
}

function materializeRanchCubPriority() {
  const visibleOrder = getVisibleRanchCubOrder()
  const visibleSet = new Set(visibleOrder)
  const savedOrder = (localStrategySettings.value.ranchCubPriority || []).filter(x => visibleSet.has(Number(x)))
  const missing = visibleOrder.filter(x => !savedOrder.includes(x))
  return [...savedOrder, ...missing]
}

function moveRanchCub(animalId: number, direction: -1 | 1) {
  const nextOrder = materializeRanchCubPriority()
  const index = nextOrder.indexOf(animalId)
  const targetIndex = index + direction
  if (index < 0 || targetIndex < 0 || targetIndex >= nextOrder.length)
    return
  const tmp = nextOrder[index]!
  nextOrder[index] = nextOrder[targetIndex]!
  nextOrder[targetIndex] = tmp
  localStrategySettings.value.ranchCubPriority = nextOrder
}

function isRanchCubExcluded(animalId: number) {
  return excludedCubIds.value.has(Number(animalId))
}

function toggleRanchCubExcluded(animalId: number) {
  const next = [...(localStrategySettings.value.ranchCubExclude || [])]
  const index = next.indexOf(Number(animalId))
  if (index >= 0)
    next.splice(index, 1)
  else
    next.push(Number(animalId))
  localStrategySettings.value.ranchCubExclude = next
}

watchEffect(() => {
  if (localStrategySettings.value.ranchCubStrategy === 'bag_priority' && currentAccountId.value)
    void loadRanchCubs()
})

// ===== 幼崽策略预览(完全照农场的 strategyPreviewLabel 写法) =====
// 农场是怎么做的(参照上面的 strategyPreviewLabel):
//   ① 先把"可购买的种子列表"拿到本地(seeds);
//   ② 策略 = 最高等级时,**本地**按 requiredLevel 排, 取第一条;
//   ③ 指标类策略(经验/时等)查一次 /api/analytics?sort=xx, 再从"可购买"里取第一条;
//   ④ 切换下拉框 → 只是重新算一遍本地数组, 立刻出结果, 不会去网络往返。
//
// 牧场之前错在: 每次切换都发 /api/ranch/cub-strategy-pick 问 worker,
// 而那个接口要实时拉商城 + 读背包, 慢的时候十几秒、账号没跑时直接失败,
// 于是"切了策略预览却不动"。
//
// 现在同构: 一次拉 /api/ranch/analytics(返回全部幼崽 + 四项指标 + 可购买状态),
// 之后所有策略都在**本地**排序, 切换即时生效。
const ranchCubRows = ref<any[]>([])
const ranchCubRowsLoading = ref(false)
const ranchCubRowsError = ref<string | null>(null)
let ranchCubRowsRequestId = 0

/** 拉一次全量幼崽排行(带四项指标), 供所有策略本地排序 */
async function loadRanchCubRows() {
  const accountId = String(currentAccountId.value || '')
  const requestId = ++ranchCubRowsRequestId
  if (!accountId) {
    ranchCubRows.value = []
    return
  }
  ranchCubRowsLoading.value = true
  ranchCubRowsError.value = null
  try {
    // 幼崽商店的解锁条件是大农场等级(MCGoods: "最低大农场等级:N"),
    // 把当前账号等级带下去, 后端据此判定 unlocked —— 与农场种子列表同一条规则。
    const playerLevel = Number(statusStore.status?.status?.level) || 0
    // sort 只是初始顺序, 前端会按当前策略重排; 不传账号也应能拿到离线快照
    const res = await api.get('/api/ranch/analytics', {
      headers: { 'x-account-id': accountId },
      params: playerLevel > 0 ? { sort: 'ratio', playerLevel } : { sort: 'ratio' },
      timeout: 20000,
    })
    if (requestId !== ranchCubRowsRequestId)
      return
    const d = res.data
    if (d?.ok === false) {
      ranchCubRows.value = []
      ranchCubRowsError.value = d?.error || '获取失败'
      return
    }
    ranchCubRows.value = Array.isArray(d?.data) ? d.data : []
  }
  catch (e: any) {
    if (requestId !== ranchCubRowsRequestId)
      return
    ranchCubRows.value = []
    ranchCubRowsError.value = e?.response?.data?.error || e?.message || '获取失败'
  }
  finally {
    if (requestId === ranchCubRowsRequestId)
      ranchCubRowsLoading.value = false
  }
}

/** 与后端 applyCubStrategy 的候选过滤保持同语义: 已解锁 + 有价 + 有收益比 */
function ranchCubIsBuyable(r: any) {
  if (!r || r.unlocked === false)
    return false
  if (!(Number(r.cost) > 0))
    return false
  if (!(Number(r.ratio) > 0))
    return false
  if (r.remaining !== null && r.remaining !== undefined && Number(r.remaining) <= 0)
    return false
  return true
}

const RANCH_CUB_METRIC: Record<string, string> = {
  max_exp: 'expPerHour',
  max_fert_exp: 'normalFertilizerExpPerHour',
  max_profit: 'profitPerHour',
  max_fert_profit: 'normalFertilizerProfitPerHour',
}

/** 按策略给幼崽排序(与后端 applyCubStrategy 同口径); 指标全空时退回收益比 */
function sortRanchCubsByStrategy(rows: any[], strategy: string) {
  const ratioOf = (x: any) => {
    const v = x?.ratio ?? x?.valueRatio
    return v === undefined || v === null ? 0 : Number(v)
  }
  const byRatio = (a: any, b: any) => (ratioOf(b) - ratioOf(a)) || (Number(a.cost) - Number(b.cost))
  if (strategy === 'max_level') {
    const hasLevel = rows.some(r => Number(r.level) > 0)
    if (!hasLevel)
      return [...rows].sort(byRatio)
    return [...rows].sort((a, b) => (Number(b.level) || 0) - (Number(a.level) || 0) || byRatio(a, b))
  }
  const metric = RANCH_CUB_METRIC[strategy]
  if (!metric)
    return [...rows].sort(byRatio)
  const hasMetric = rows.some(r => r[metric] !== null && r[metric] !== undefined)
  if (!hasMetric)
    return [...rows].sort(byRatio)
  return [...rows].sort((a, b) => {
    const av = a[metric]
    const bv = b[metric]
    if (av === null || av === undefined)
      return 1
    if (bv === null || bv === undefined)
      return -1
    return (Number(bv) - Number(av)) || byRatio(a, b)
  })
}

/** 策略 → 面板上的中文名(与下拉框标签一致) */
const RANCH_CUB_STRATEGY_TEXT: Record<string, string> = {
  max_level: '最高等级动物',
  max_exp: '最大经验/时',
  max_fert_exp: '最大普通肥经验/时',
  max_profit: '最大净利润/时',
  max_fert_profit: '最大普通肥净利润/时',
  bag_priority: '背包幼崽优先',
}

/** 指标策略 → 命中值时展示的读数, 让"换了策略"看得见 */
const RANCH_CUB_METRIC_TEXT: Record<string, string> = {
  max_exp: '经验/时',
  max_fert_exp: '普通肥经验/时',
  max_profit: '净利/时',
  max_fert_profit: '普通肥净利/时',
}

/** 幼崽窝/棚归属(60xxx=窝(小动物), 70xxx=棚(大动物)); 预览文案与背包列表角标都要区分 */
function ranchCubHousingOf(animalId: any) {
  const id = Number(animalId) || 0
  return id >= 70000 && id < 80000 ? 'pen' : 'coop'
}
function ranchCubHousingText(animalId: any) {
  return ranchCubHousingOf(animalId) === 'pen' ? '棚·' : '窝·'
}

/**
 * 预览文案 —— 纯本地 computed, 切换策略立即变化。
 * 农场语义: bag_priority 时预览显示"第二优先策略"会选中的那只。
 */
const ranchCubPreviewLabel = computed<string | null>(() => {
  const strategy0 = String(localStrategySettings.value.ranchCubStrategy || '')
  if (!strategy0)
    return null
  const strategy = strategy0 === 'bag_priority'
    ? String(localStrategySettings.value.ranchCubFallbackStrategy || 'max_level')
    : strategy0

  // 背包幼崽优先的顺序(排外已剔除), 用户不保存也能立刻反映
  const excluded = new Set((localStrategySettings.value.ranchCubExclude || []).map(x => Number(x)))
  const priority = (localStrategySettings.value.ranchCubPriority || []).map(x => Number(x))
  const indexMap = new Map<number, number>()
  priority.forEach((id, i) => indexMap.set(id, i))

  const rows = ranchCubRows.value || []
  if (ranchCubRowsLoading.value && rows.length === 0)
    return '加载中...'
  if (ranchCubRowsError.value)
    return `预览不可用: ${ranchCubRowsError.value}`

  const buyable = rows.filter(r => ranchCubIsBuyable(r) && !excluded.has(Number(r.animalId)))
  if (buyable.length === 0) {
    // 全部被等级锁住时要说清楚, 否则用户只看到"没有可买幼崽"却不知道为什么
    const locked = rows
      .filter(r => r.levelLocked)
      .sort((a, b) => (Number(a.requiredLevel) || 0) - (Number(b.requiredLevel) || 0))
    const lv = locked[0]
    if (lv) {
      return `农场等级不足: 需 Lv${lv.requiredLevel} 才能买 ${lv.name}(当前 Lv${lv.playerLevel ?? '?'})`
    }
    return '商店暂无可买幼崽(未解锁/无收益)'
  }

  const pick = sortRanchCubsByStrategy(buyable, strategy)[0]
  if (!pick)
    return '暂无可用幼崽'

  // bag_priority: 背包里真有幼崽时, 实际先做的是入栏 —— 与农场"背包优先"一致地提示
  if (strategy0 === 'bag_priority') {
    const bagCubs = (ranchCubs.value || [])
      .filter(c => !excluded.has(Number(c.animalId)))
      .sort((a, b) => {
        const ai = indexMap.has(a.animalId) ? indexMap.get(a.animalId)! : Number.MAX_SAFE_INTEGER
        const bi = indexMap.has(b.animalId) ? indexMap.get(b.animalId)! : Number.MAX_SAFE_INTEGER
        return ai - bi
      })
    const first = bagCubs[0]
    if (first) {
      const total = bagCubs.reduce((n, c) => n + (Number(c.count) || 0), 0)
      return `先入栏: ${ranchCubHousingText(first.animalId)}${first.name}(背包还有 ${total} 只)`
    }
  }

  const level = pick.level ?? '-'
  const metricText = RANCH_CUB_METRIC_TEXT[strategy] || ''
  // ⚠ 必须把"当前按哪个策略算的"写出来:
  //   四个指标策略在这套数据下经常选出同一只(孔雀在 经验/普通肥经验/净利/普通肥净利
  //   四项上都是第一), 只显示动物名会让人以为"切换没生效"。
  // 2026-11-22: 预览要区别窝/棚(60xxx=窝小动物, 70xxx=棚大动物), 买错了入错栏
  const who = `Lv${level} ${ranchCubHousingText(pick.animalId)}${pick.name}`
  if (strategy0 === 'bag_priority') {
    return `背包无可用幼崽 → 按${RANCH_CUB_STRATEGY_TEXT[strategy] || strategy}买 ${who}`
  }
  return `${RANCH_CUB_STRATEGY_TEXT[strategy0] || strategy0} → ${who}${metricText ? `(${metricText})` : ''}`
})

// 只在切账号时重拉一次全量排行; 切换策略走上面的 computed, 不发请求(所以是实时的)
watch(currentAccountId, () => {
  void loadRanchCubRows()
}, { immediate: true })

const analyticsSortByMap: Record<string, string> = {
  max_exp: 'exp',
  max_fert_exp: 'fert',
  max_profit: 'profit',
  max_fert_profit: 'fert_profit',
}

const strategyPreviewLabel = ref<string | null>(null)

watchEffect(async (onCleanup) => {
  const requestId = ++strategyPreviewRequestId
  const accountId = String(currentAccountId.value || '')
  const saveEpoch = accountSaveEpoch
  let cancelled = false
  onCleanup(() => {
    cancelled = true
  })

  let strategy = localStrategySettings.value.plantingStrategy
  if (strategy === 'preferred') {
    strategyPreviewLabel.value = null
    return
  }
  if (strategy === 'bag_priority') {
    strategy = localStrategySettings.value.bagSeedFallbackStrategy || 'level'
    if (strategy === 'preferred') {
      const preferredId = localStrategySettings.value.preferredSeedId
      if (preferredId > 0 && seeds.value) {
        const seed = seeds.value.find(s => s.seedId === preferredId)
        if (seed) {
          strategyPreviewLabel.value = `${seed.requiredLevel}级 ${seed.name}`
        }
        else {
          strategyPreviewLabel.value = '未选择优先种子'
        }
      }
      else {
        strategyPreviewLabel.value = '未选择优先种子'
      }
      return
    }
  }
  if (!seeds.value || seeds.value.length === 0) {
    strategyPreviewLabel.value = null
    return
  }
  const available = seeds.value.filter(s => !s.locked && !s.soldOut)
  if (available.length === 0) {
    strategyPreviewLabel.value = '暂无可用种子'
    return
  }
  if (strategy === 'level') {
    const best = [...available].sort((a, b) => b.requiredLevel - a.requiredLevel)[0]
    strategyPreviewLabel.value = best ? `${best.requiredLevel}级 ${best.name}` : null
    return
  }
  const sortBy = analyticsSortByMap[strategy]
  if (sortBy) {
    if (!accountId) {
      strategyPreviewLabel.value = null
      return
    }
    try {
      const res = await api.get(`/api/analytics?sort=${sortBy}`, {
        headers: { 'x-account-id': accountId },
      })
      const stillCurrent = !cancelled
        && requestId === strategyPreviewRequestId
        && saveEpoch === accountSaveEpoch
        && String(currentAccountId.value || '') === accountId
      if (!stillCurrent)
        return
      const rankings: any[] = res.data?.ok ? (res.data.data || []) : []
      const availableIds = new Set(available.map(s => s.seedId))
      const match = rankings.find(r => availableIds.has(Number(r.seedId)))
      if (match) {
        const seed = available.find(s => s.seedId === Number(match.seedId))
        strategyPreviewLabel.value = seed ? `${seed.requiredLevel}级 ${seed.name}` : null
      }
      else {
        strategyPreviewLabel.value = '暂无匹配种子'
      }
    }
    catch {
      if (!cancelled
        && requestId === strategyPreviewRequestId
        && saveEpoch === accountSaveEpoch
        && String(currentAccountId.value || '') === accountId) {
        strategyPreviewLabel.value = null
      }
    }
  }
})

function syncLocalStrategySettings(submitted?: any) {
  if (!settings.value)
    return

  const loaded = {
    plantingStrategy: settings.value.plantingStrategy,
    preferredSeedId: settings.value.preferredSeedId,
    bagSeedPriority: settings.value.bagSeedPriority ?? [],
    bagSeedFallbackStrategy: settings.value.bagSeedFallbackStrategy ?? 'level',
    plantSeedExclude: settings.value.plantSeedExclude ?? [],
    illustratedPlanMode: settings.value.illustratedPlanMode ?? 'off',
    ranchIllustratedPlanMode: settings.value.ranchIllustratedPlanMode ?? 'off',
    // 牧场幼崽策略
    ranchCubStrategy: settings.value.ranchCubStrategy ?? 'max_profit',
    ranchCubPriority: settings.value.ranchCubPriority ?? [],
    ranchCubExclude: settings.value.ranchCubExclude ?? [],
    ranchCubFallbackStrategy: settings.value.ranchCubFallbackStrategy ?? 'max_level',
    stealDelaySeconds: settings.value.stealDelaySeconds ?? 0,
    plantOrderRandom: !!settings.value.plantOrderRandom,
    plantDelaySeconds: settings.value.plantDelaySeconds ?? 0,
    // 牧场幼崽策略
    intervals: {
      farmMin: settings.value.intervals?.farmMin ?? 2,
      farmMax: settings.value.intervals?.farmMax ?? 5,
      helpMin: settings.value.intervals?.helpMin ?? 10,
      helpMax: settings.value.intervals?.helpMax ?? 15,
      stealMin: settings.value.intervals?.stealMin ?? 10,
      stealMax: settings.value.intervals?.stealMax ?? 15,
      ranchMin: settings.value.intervals?.ranchMin ?? 20,
      ranchMax: settings.value.intervals?.ranchMax ?? 25,
      ranchDailyMin: settings.value.intervals?.ranchDailyMin ?? 600,
      ranchDailyMax: settings.value.intervals?.ranchDailyMax ?? 900,
      ranchStealMin: settings.value.intervals?.ranchStealMin ?? 20,
      ranchStealMax: settings.value.intervals?.ranchStealMax ?? 25,
    },
    friendQuietHours: {
      enabled: settings.value.friendQuietHours?.enabled ?? false,
      start: settings.value.friendQuietHours?.start ?? '23:00',
      end: settings.value.friendQuietHours?.end ?? '07:00',
    },
  }

  if (!submitted) {
    localStrategySettings.value = cloneJsonValue(loaded)
    return
  }

  const current = cloneJsonValue(localStrategySettings.value)
  const merged = cloneJsonValue(current)
  const currentRecord = current as Record<string, any>
  const mergedRecord = merged as Record<string, any>
  const loadedRecord = loaded as Record<string, any>
  for (const key of Object.keys(loadedRecord)) {
    if (draftValuesEqual(currentRecord[key], submitted[key]))
      mergedRecord[key] = cloneJsonValue(loadedRecord[key])
  }
  localStrategySettings.value = merged
}

// ==================== 自动控制 ====================
const automationSaving = ref(false)
let automationSaveRequest = 0

// 土地类型以服务端 /api/game-version 下发的为准(后端 config/land-types.js 是唯一来源)。
// 这里保留一份兜底, 避免接口还没返回时勾选框是空的。
const LAND_TYPE_FALLBACK = ['blue', 'amethyst', 'gold', 'black', 'red', 'normal']
const landTypeLabels = ref<Record<string, string>>({
  blue: '蓝晶土地',
  amethyst: '紫晶土地',
  gold: '金土地',
  black: '黑土地',
  red: '红土地',
  normal: '普通土地',
})
// 类型 key 集合固定(只用于"全选/过滤"判断), 不随接口变化
const allFertilizerLandTypes = [...LAND_TYPE_FALLBACK]

/**
 * 自动化开关的默认值。
 *
 * 这份默认值原本在文件里写了三遍(响应式初值 + syncLocalAutomationSettings
 * 的两处兜底), 新增一个开关要改三处, 漏一处就会出现"保存了但页面回显成默认值"。
 * 现在统一由这个工厂产出, 只有 fertilizer 策略因场景不同由参数指定。
 */
function createDefaultAutomation(fertilizer: string = 'none') {
  return {
    farm: false,
    task: false,
    sell: false,
    friend: false,
    farm_push: false,
    land_upgrade: false,
    friend_steal: false,
    friend_help: false,
    friend_bad: false,
    friend_help_exp_limit: false,
    fertilizer_gift: false,
    fertilizer_buy_organic: false,
    fertilizer_buy_normal: false,
    mystery_shop: false,
    star_light_up: false,
    solar_terms: false,
    weather_task: false,
    weather_research: false,
    charity_task: false,
    mengchong_task: false,
    mengchong_hunt: false,
    auto_use_items: true,
    ranch_auto: true,
    ranch_sell: true,
    ranch_buy_cubs: true,
    ranch_rotation: true,
    ranch_task: true,
    ranch_steal: true,
    ranch_stroke: true,
    ranch_hazard: false,
    ranch_clean: true,
    ranch_upgrade: true,
    ranch_unlock: true,
    ranch_harvest: true,
    ranch_produce: true,
    ranch_feedmachine: true,
    ranch_buy_grass: true,
    rob_treasure: false,
    fertilizer,
    skip_own_weed_bug: false,
    fertilizer_multi_season: false,
    fertilizer_land_types: [...allFertilizerLandTypes],
    fertilizer_smart_seconds: 300,
    ranch_can: 'smart',
    ranch_can_smart_seconds: 300,
    ranch_can_buy_normal: false,
    ranch_can_buy_normal_count: 10,
    ranch_can_buy_normal_threshold_hours: 10,
    ranch_can_buy_organic: false,
    ranch_can_buy_organic_count: 10,
    ranch_can_buy_organic_threshold_hours: 10,
    ranch_can_buy_check_interval_minutes: 10,
  }
}
const fertilizerLandTypeOptions = computed(() =>
  allFertilizerLandTypes.map(value => ({ label: landTypeLabels.value[value] || value, value })),
)

async function loadLandTypes() {
  try {
    const { data } = await api.get('/api/game-version')
    const list = data?.landTypes
    if (Array.isArray(list) && list.length) {
      landTypeLabels.value = Object.fromEntries(list.map((it: any) => [String(it.value), String(it.label)]))
    }
  }
  catch {
    // 取不到就用兜底, 不影响其它设置
  }
}

function normalizeFertilizerLandTypes(input: unknown) {
  const source = Array.isArray(input) ? input : allFertilizerLandTypes
  const normalized: string[] = []
  for (const item of source) {
    const value = String(item || '').trim().toLowerCase()
    if (!allFertilizerLandTypes.includes(value))
      continue
    if (normalized.includes(value))
      continue
    normalized.push(value)
  }
  // 旧配置全选(无蓝晶土地)视为"全部土地"；用户主动取消勾选则保持原样
  const legacy = allFertilizerLandTypes.filter(type => type !== 'blue')
  if (normalized.length === legacy.length && legacy.every(type => normalized.includes(type)))
    return [...allFertilizerLandTypes]
  return normalized
}

const localAutomationSettings = ref({
  automation: createDefaultAutomation('normal'),
  // 夺宝(抢宝)
  robTreasureIntervalMinutes: 10,
  robMaxPerRun: 1,
  robDailyLimit: 20,
  buyBookEnabled: true,
  buyBookCount: 2,
  limitedPackEnabled: true,
  collectionEnabled: true,
  autumnWishEnabled: true,
  fireworkEnabled: false,
  fireworkMode: 'self',
  fireworkCount: 1,
  happyShareEnabled: true,
  milkTeaEnabled: true,
  milkTeaCashier: true,
  milkTeaCraft: true,
  milkTeaSpeaker: false,
  milkTeaStoreName: '奶茶小铺',
  milkTeaHireDuration: 1,
  milkTeaAutoInteract: false,
  milkTeaAutoWage: true,
  milkTeaAutoBuySeed: false,
  milkTeaSeedBuyCount: 1,
  milkTeaAutoUpgrade: true,
  milkTeaInteractType: 2,
  sellGoldenFruit: false,
  adGiftEnabled: true,
  // 口令码(2026-12-04)
  giftCodeEnabled: true,
  giftCodes: [] as string[],
  // 稀有商店(2026-12-04): 只买金币位 + 看广告刷新
  refreshShopEnabled: true,
  refreshShopBuyWithDiamond: false,
  refreshShopAdRefresh: true,
  refreshShopMaxGoldPerSlot: 0,
  refreshShopMaxRounds: 2,
  // 以薯换福
  mapleEnabled: true,
  mapleSell: true,
  mapleSellMinTier: 3,
  mapleAutoExchange: false,
  mapleExchangeRules: [],
  mugeEnabled: true,
  // 防封号(低调)模式
  stealthEnabled: false,
  stealthOnlineMinMinutes: 3,
  stealthOnlineMaxMinutes: 8,
  stealthOfflineMinMinutes: 20,
  stealthOfflineMaxMinutes: 60,
  stealthWakeForRipe: true,
  fertilizerBuyOrganicCount: 1,
  fertilizerBuyOrganicThresholdHours: 10,
  fertilizerBuyNormalCount: 1,
  fertilizerBuyNormalThresholdHours: 10,
  fertilizerBuyCheckIntervalMinutes: 60,
})

const fertilizerOptions = [
  { label: '普通 + 快成熟有机', value: 'smart' },
  { label: '普通 + 有机', value: 'both' },
  { label: '仅普通化肥', value: 'normal' },
  { label: '仅有机化肥', value: 'organic' },
  { label: '不施肥', value: 'none' },
]

// 牧场罐头策略(与施肥策略同构: 普通/有机罐头 ↔ 普通/有机化肥)
const ranchCanOptions = [
  { label: '普通 + 快成熟有机', value: 'smart' },
  { label: '普通 + 有机', value: 'both' },
  { label: '仅普通罐头', value: 'normal' },
  { label: '仅有机罐头', value: 'organic' },
  { label: '不喂罐头', value: 'none' },
]

// 活动菜单在后台被关闭时, 对应自动化开关必须一并关闭
const activityStatus = ref<Record<string, boolean>>({})
const ACTIVITY_GATED_AUTOMATION: Record<string, string> = {
  star_light_up: 'qianXingEnabled',
  weather_task: 'yuLuoChengShiEnabled',
  weather_research: 'yuLuoChengShiEnabled',
  charity_task: 'gongYiXiaoHongHuaEnabled',
  mengchong_task: 'mengChongEnabled',
  mengchong_hunt: 'mengChongEnabled',
}
const isMilkTeaActivityGated = computed(() => activityStatus.value.milkTeaEnabled === false)
const isMapleActivityGated = computed(() => activityStatus.value.mapleEnabled === false)
const isMugeActivityGated = computed(() => activityStatus.value.mugeEnabled === false)

function isAutomationGated(key: string): boolean {
  const flagKey = ACTIVITY_GATED_AUTOMATION[key]
  return !!flagKey && activityStatus.value[flagKey] === false
}

function autoLabel(key: string, base: string): string {
  return isAutomationGated(key) ? `${base}（活动已在后台关闭）` : base
}

/** 把被后台关闭的活动的自动化开关强制置为 false */
function applyActivityGate() {
  if (isMilkTeaActivityGated.value)
    localAutomationSettings.value.milkTeaEnabled = false
  if (activityStatus.value.mapleEnabled === false)
    localAutomationSettings.value.mapleEnabled = false
  if (isMugeActivityGated.value)
    localAutomationSettings.value.mugeEnabled = false

  const auto = localAutomationSettings.value.automation as any
  if (!auto)
    return
  for (const key of Object.keys(ACTIVITY_GATED_AUTOMATION)) {
    if (isAutomationGated(key))
      auto[key] = false
  }
}

// ===== 防封号(低调)模式: 状态与手动切换 =====
const stealthStatus = ref<any>(null)
const stealthLoading = ref(false)
const stealthStatusError = ref('')
const stealthSaveState = ref<'idle' | 'saving' | 'saved' | 'error'>('idle')
const stealthSavedAt = ref('')
const stealthSaveError = ref('')
let stealthSaveTimer: any = null
let stealthSaveRequest = 0
let stealthStatusRequest = 0
let stealthForceRequest = 0

function resetStealthSaveState() {
  if (stealthSaveTimer)
    clearTimeout(stealthSaveTimer)
  stealthSaveTimer = null
  stealthSaveState.value = 'idle'
  stealthSavedAt.value = ''
  stealthSaveError.value = ''
}

function resetStealthForAccountChange() {
  stealthStatusRequest += 1
  stealthForceRequest += 1
  stealthStatus.value = null
  stealthStatusError.value = ''
  stealthLoading.value = false
  resetStealthSaveState()
}

async function fetchStealthStatus() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    stealthStatus.value = null
    stealthStatusError.value = ''
    return
  }
  const requestId = ++stealthStatusRequest
  const saveEpoch = accountSaveEpoch
  const isCurrentRequest = () => requestId === stealthStatusRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
  try {
    const res = await api.get('/api/stealth/status', {
      headers: { 'x-account-id': accountId },
    })
    if (!isCurrentRequest())
      return
    if (res.data?.ok) {
      stealthStatus.value = res.data.data
      stealthStatusError.value = ''
    }
    else {
      stealthStatusError.value = `后台未返回防封号状态：${apiError(res, res.data?.data) || '未知原因'}`
    }
  }
  catch (e: any) {
    if (!isCurrentRequest())
      return
    const code = e?.response?.status
    stealthStatusError.value = code === 404
      ? '后台没有 /api/stealth 接口 —— 说明后台进程还是旧版本，请重启后台（core）后再试'
      : `无法读取防封号状态：${e?.response?.data?.error || e?.message || '请求失败'}`
  }
}

/** 当前防封号表单值(用于自动保存) */
function stealthPayload() {
  return {
    stealthEnabled: !!localAutomationSettings.value.stealthEnabled,
    stealthOnlineMinMinutes: Number(localAutomationSettings.value.stealthOnlineMinMinutes) || 3,
    stealthOnlineMaxMinutes: Number(localAutomationSettings.value.stealthOnlineMaxMinutes) || 8,
    stealthOfflineMinMinutes: Number(localAutomationSettings.value.stealthOfflineMinMinutes) || 20,
    stealthOfflineMaxMinutes: Number(localAutomationSettings.value.stealthOfflineMaxMinutes) || 60,
    stealthWakeForRipe: localAutomationSettings.value.stealthWakeForRipe !== false,
  }
}
/** 后台已保存的防封号值 */
function stealthSavedPayload() {
  const s: any = settings.value || {}
  return {
    stealthEnabled: !!s.stealthEnabled,
    stealthOnlineMinMinutes: s.stealthOnlineMinMinutes ?? 3,
    stealthOnlineMaxMinutes: s.stealthOnlineMaxMinutes ?? 8,
    stealthOfflineMinMinutes: s.stealthOfflineMinMinutes ?? 20,
    stealthOfflineMaxMinutes: s.stealthOfflineMaxMinutes ?? 60,
    stealthWakeForRipe: s.stealthWakeForRipe !== false,
  }
}
function stealthSame(a: any, b: any) {
  return a.stealthEnabled === b.stealthEnabled
    && a.stealthOnlineMinMinutes === b.stealthOnlineMinMinutes
    && a.stealthOnlineMaxMinutes === b.stealthOnlineMaxMinutes
    && a.stealthOfflineMinMinutes === b.stealthOfflineMinMinutes
    && a.stealthOfflineMaxMinutes === b.stealthOfflineMaxMinutes
    && a.stealthWakeForRipe === b.stealthWakeForRipe
}

/** 有未保存的改动 */
const stealthDirty = computed(() => !stealthSame(stealthPayload(), stealthSavedPayload()))

/** 只保存防封号相关设置(自动保存用, 不影响其它未保存的编辑) */
async function saveStealthSettings() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || settingsLoading.value || settingsLoadError.value
    || String(settingStore.settingsAccountId) !== accountId) {
    return
  }
  const saveEpoch = accountSaveEpoch
  const requestId = ++stealthSaveRequest
  const isCurrentSave = () => requestId === stealthSaveRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
    && String(settingStore.settingsAccountId) === accountId

  stealthSaveState.value = 'saving'
  stealthSaveError.value = ''
  try {
    const submitted = stealthPayload()
    const payload = submitted
    const res = await settingStore.saveSettings(accountId, payload)
    if (res?.stale || !isCurrentSave())
      return
    if (res?.ok) {
      // 同步到本地 settings, 让"未保存"提示消失
      Object.assign(settings.value as any, submitted)
      stealthSaveState.value = 'saved'
      stealthSavedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      if (isCurrentSave())
        await fetchStealthStatus()
    }
    else {
      stealthSaveState.value = 'error'
      stealthSaveError.value = res?.error || '保存失败'
    }
  }
  catch (e: any) {
    if (!isCurrentSave())
      return
    stealthSaveState.value = 'error'
    stealthSaveError.value = e?.response?.data?.error || e?.message || '保存失败'
  }
}

// 防封号设置改动后自动保存(免去"改了但忘记点保存")
watch(
  () => {
    const payload = stealthPayload()
    return JSON.stringify(payload)
  },
  () => {
    const accountId = String(currentAccountId.value || '')
    if (!accountId || !stealthDirty.value || settingsLoading.value || settingsLoadError.value
      || String(settingStore.settingsAccountId) !== accountId) {
      return
    }
    if (stealthSaveTimer)
      clearTimeout(stealthSaveTimer)
    stealthSaveTimer = setTimeout(() => {
      void saveStealthSettings()
    }, 700)
  },
)

async function handleForceStealth(action: 'online' | 'offline') {
  const accountId = String(currentAccountId.value || '')
  if (!accountId)
    return
  const saveEpoch = accountSaveEpoch
  const requestId = ++stealthForceRequest
  const isCurrentRequest = () => requestId === stealthForceRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
  stealthLoading.value = true
  try {
    const res = await api.post('/api/stealth/force', { action }, { headers: { 'x-account-id': accountId } })
    if (!isCurrentRequest())
      return
    if (res.data?.ok) {
      const detail = res.data?.data?.message
      showAlert(detail || (action === 'offline' ? '已手动下线' : '已手动上线'), 'primary')
      await fetchStealthStatus()
    }
    else {
      showAlert(apiError(res, res.data?.data) || '操作失败', 'danger')
    }
  }
  catch (e: any) {
    if (!isCurrentRequest())
      return
    showAlert(e?.response?.data?.error || e?.message || '操作失败', 'danger')
  }
  finally {
    if (isCurrentRequest())
      stealthLoading.value = false
  }
}

/** 当前账号的防封号状态 */
const myStealth = computed(() => {
  const list = stealthStatus.value?.accounts || []
  return list.find((x: any) => String(x.accountId) === String(currentAccountId.value || '')) || null
})

function fmtClock(ms: number) {
  if (!ms)
    return '-'
  const d = new Date(ms)
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

function fmtRemain(sec: number) {
  const v = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(v / 60)
  return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分`
}

async function fetchActivityStatus() {
  try {
    const res = await api.get('/api/activities/status')
    if (res.data) {
      activityStatus.value = {
        heFengEnabled: res.data.heFengEnabled !== false,
        qingNiangEnabled: res.data.qingNiangEnabled !== false,
        qianXingEnabled: res.data.qianXingEnabled !== false,
        yuLuoChengShiEnabled: res.data.yuLuoChengShiEnabled !== false,
        gongYiXiaoHongHuaEnabled: res.data.gongYiXiaoHongHuaEnabled !== false,
        mengChongEnabled: res.data.mengChongEnabled !== false,
        milkTeaEnabled: res.data.milkTeaEnabled !== false,
        mapleEnabled: res.data.mapleEnabled !== false,
        mugeEnabled: res.data.mugeEnabled !== false,
      }
      applyActivityGate()
    }
  }
  catch {
    // 状态取不到时不拦截
  }
}

function syncLocalAutomationSettings(submitted?: any) {
  const currentDraft = submitted ? cloneJsonValue(localAutomationSettings.value) : null
  if (settings.value) {
    if (!settings.value.automation) {
      localAutomationSettings.value.automation = createDefaultAutomation()
    }
    else {
      localAutomationSettings.value.automation = {
        ...createDefaultAutomation(),
        ...settings.value.automation,
      }
    }
    localAutomationSettings.value.automation.fertilizer_land_types = normalizeFertilizerLandTypes(localAutomationSettings.value.automation.fertilizer_land_types)
    if (localAutomationSettings.value.automation.fertilizer_smart_seconds === undefined) {
      localAutomationSettings.value.automation.fertilizer_smart_seconds = 300
    }
    localAutomationSettings.value.stealthEnabled = !!settings.value.stealthEnabled
    localAutomationSettings.value.stealthOnlineMinMinutes = settings.value.stealthOnlineMinMinutes ?? 3
    localAutomationSettings.value.stealthOnlineMaxMinutes = settings.value.stealthOnlineMaxMinutes ?? 8
    localAutomationSettings.value.stealthOfflineMinMinutes = settings.value.stealthOfflineMinMinutes ?? 20
    localAutomationSettings.value.stealthOfflineMaxMinutes = settings.value.stealthOfflineMaxMinutes ?? 60
    localAutomationSettings.value.stealthWakeForRipe = settings.value.stealthWakeForRipe !== false
    localAutomationSettings.value.robTreasureIntervalMinutes = settings.value.robTreasureIntervalMinutes ?? 10
    localAutomationSettings.value.robMaxPerRun = settings.value.robMaxPerRun ?? 1
    localAutomationSettings.value.robDailyLimit = settings.value.robDailyLimit ?? 20
    localAutomationSettings.value.buyBookEnabled = settings.value.buyBookEnabled ?? true
    localAutomationSettings.value.buyBookCount = settings.value.buyBookCount ?? 2
    localAutomationSettings.value.limitedPackEnabled = settings.value.limitedPackEnabled ?? true
    localAutomationSettings.value.collectionEnabled = settings.value.collectionEnabled ?? true
    localAutomationSettings.value.autumnWishEnabled = settings.value.autumnWishEnabled ?? true
    localAutomationSettings.value.fireworkEnabled = settings.value.fireworkEnabled ?? false
    localAutomationSettings.value.fireworkMode = settings.value.fireworkMode === 'friend' ? 'friend' : 'self'
    localAutomationSettings.value.fireworkCount = settings.value.fireworkCount ?? 1
    localAutomationSettings.value.happyShareEnabled = settings.value.happyShareEnabled ?? true
    localAutomationSettings.value.milkTeaEnabled = settings.value.milkTeaEnabled ?? true
    localAutomationSettings.value.milkTeaCashier = settings.value.milkTeaCashier ?? true
    localAutomationSettings.value.milkTeaCraft = settings.value.milkTeaCraft ?? true
    localAutomationSettings.value.milkTeaSpeaker = settings.value.milkTeaSpeaker ?? false
    localAutomationSettings.value.milkTeaStoreName = settings.value.milkTeaStoreName ?? '奶茶小铺'
    localAutomationSettings.value.milkTeaHireDuration = normalizeMilkTeaHireDuration(settings.value.milkTeaHireDuration)
    localAutomationSettings.value.milkTeaAutoInteract = settings.value.milkTeaAutoInteract ?? false
    localAutomationSettings.value.milkTeaAutoWage = settings.value.milkTeaAutoWage !== false
    localAutomationSettings.value.milkTeaAutoBuySeed = !!settings.value.milkTeaAutoBuySeed
    localAutomationSettings.value.milkTeaSeedBuyCount = Math.max(1, Math.min(9999, Number(settings.value.milkTeaSeedBuyCount) || 1))
    localAutomationSettings.value.milkTeaAutoUpgrade = settings.value.milkTeaAutoUpgrade !== false
    localAutomationSettings.value.milkTeaInteractType = settings.value.milkTeaInteractType ?? 2
    localAutomationSettings.value.sellGoldenFruit = settings.value.sellGoldenFruit ?? false
    localAutomationSettings.value.adGiftEnabled = settings.value.adGiftEnabled ?? true
    localAutomationSettings.value.giftCodeEnabled = (settings.value as any).giftCodeEnabled ?? true
    localAutomationSettings.value.giftCodes = Array.isArray((settings.value as any).giftCodes) ? (settings.value as any).giftCodes : []
    localAutomationSettings.value.refreshShopEnabled = (settings.value as any).refreshShopEnabled ?? true
    localAutomationSettings.value.refreshShopBuyWithDiamond = !!(settings.value as any).refreshShopBuyWithDiamond
    localAutomationSettings.value.refreshShopAdRefresh = (settings.value as any).refreshShopAdRefresh ?? true
    localAutomationSettings.value.refreshShopMaxGoldPerSlot = Math.max(0, Number((settings.value as any).refreshShopMaxGoldPerSlot) || 0)
    localAutomationSettings.value.refreshShopMaxRounds = Math.max(1, Math.min(3, Number((settings.value as any).refreshShopMaxRounds) || 2))
    localAutomationSettings.value.mapleEnabled = settings.value.mapleEnabled ?? true
    localAutomationSettings.value.mapleSell = settings.value.mapleSell ?? true
    localAutomationSettings.value.mapleSellMinTier = Number(settings.value.mapleSellMinTier) || 3
    localAutomationSettings.value.mapleAutoExchange = !!settings.value.mapleAutoExchange
    localAutomationSettings.value.mugeEnabled = (settings.value as any).mugeEnabled ?? true
    localAutomationSettings.value.fertilizerBuyOrganicCount = settings.value.fertilizerBuyOrganicCount ?? 1
    localAutomationSettings.value.fertilizerBuyOrganicThresholdHours = settings.value.fertilizerBuyOrganicThresholdHours ?? 10
    localAutomationSettings.value.fertilizerBuyNormalCount = settings.value.fertilizerBuyNormalCount ?? 1
    localAutomationSettings.value.fertilizerBuyNormalThresholdHours = settings.value.fertilizerBuyNormalThresholdHours ?? 10
    localAutomationSettings.value.fertilizerBuyCheckIntervalMinutes = settings.value.fertilizerBuyCheckIntervalMinutes ?? 60
    applyActivityGate()

    if (currentDraft) {
      const loaded = cloneJsonValue(localAutomationSettings.value)
      const merged = cloneJsonValue(currentDraft)
      const currentRecord = currentDraft as Record<string, any>
      const mergedRecord = merged as Record<string, any>
      const loadedRecord = loaded as Record<string, any>
      for (const key of Object.keys(loadedRecord)) {
        if (key === 'automation')
          continue
        if (draftValuesEqual(currentRecord[key], submitted?.[key]))
          mergedRecord[key] = cloneJsonValue(loadedRecord[key])
      }

      const currentAutomation = (currentDraft.automation || {}) as Record<string, any>
      const mergedAutomation = (merged.automation || {}) as Record<string, any>
      const loadedAutomation = (loaded.automation || {}) as Record<string, any>
      const submittedAutomation = (submitted?.automation || {}) as Record<string, any>
      for (const key of Object.keys(loadedAutomation)) {
        if (draftValuesEqual(currentAutomation[key], submittedAutomation[key]))
          mergedAutomation[key] = cloneJsonValue(loadedAutomation[key])
      }
      mergedRecord.automation = mergedAutomation
      localAutomationSettings.value = merged
    }
  }
}

async function saveStrategySettings() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || settingsLoading.value || settingsLoadError.value
    || String(settingStore.settingsAccountId) !== accountId) {
    return
  }
  const saveEpoch = accountSaveEpoch
  const requestId = ++strategySaveRequest
  const isCurrentSave = () => requestId === strategySaveRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
    && String(settingStore.settingsAccountId) === accountId

  strategySaving.value = true
  try {
    const fullSettings = buildCompleteSettingsPayload()
    const submitted = {
      strategy: cloneJsonValue(localStrategySettings.value),
      automation: cloneJsonValue(localAutomationSettings.value),
    }
    const res = await settingStore.saveSettings(accountId, fullSettings)
    if (!isCurrentSave() || res.stale)
      return
    if (res.ok) {
      syncLoadedSettings(submitted)
      showAlert('策略设置已保存', 'primary')
    }
    else {
      if (res.refreshed)
        syncLoadedSettings(submitted)
      showAlert(`保存失败: ${res.error}`, 'danger')
    }
  }
  finally {
    if (requestId === strategySaveRequest)
      strategySaving.value = false
  }
}

function buildCompleteSettingsPayload() {
  applyActivityGate()
  return {
    ...settings.value,
    ...localStrategySettings.value,
    ...localAutomationSettings.value,
    automation: JSON.parse(JSON.stringify(localAutomationSettings.value.automation || {})),
  }
}

/** 立即执行一次自动夺宝 */
const buyBookRunning = ref(false)
const buyBookResult = ref('')

/** 当前账号是不是 QQ 端 —— QQ 小程序没有广告能力, 看广告礼包只存在于微信端 */
const isQQAccount = computed(() => {
  const acc: any = accounts.value.find((a: any) => String(a.id) === String(currentAccountId.value))
  return String(acc?.platform || '') === 'qq'
})

/** 看广告礼包: 跳过广告直接领(手动试跑) */
const adGiftBusy = ref(false)
const adGiftResult = ref('')
async function adGiftAction() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  adGiftBusy.value = true
  adGiftResult.value = ''
  try {
    // 该流程要等 30+ 秒(模拟看广告时长), 单独放宽超时
    const res = await api.post('/api/mall/ad-gift/claim', {}, { headers: { 'x-account-id': accountId }, timeout: 65000 })
    const d = res.data?.data || {}
    if (apiError(res, res.data?.data)) {
      adGiftResult.value = apiError(res, res.data?.data) || '失败'
      return
    }
    if (d.ok)
      adGiftResult.value = `已跳过广告领取 ${d.itemName || ''}${d.gained ? ` +${d.gained}` : ''}`
    else adGiftResult.value = `未领取：${d.reason || '未知原因'}${d.hint ? `（${d.hint}）` : ''}`
  }
  catch (e: any) {
    adGiftResult.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    adGiftBusy.value = false
  }
}

/** 口令码(2026-12-04): 一行一个码; 已领过的码落盘在服务端, 不会再发请求 */
const giftCodeBusy = ref(false)
const giftCodeResult = ref('')
const giftCodeStatus = ref<any>(null)
const giftCodesText = computed({
  get: () => (localAutomationSettings.value.giftCodes || []).join('\n'),
  set: (v: string) => {
    localAutomationSettings.value.giftCodes = String(v || '')
      .split(/\r?\n/)
      .map(x => x.trim())
      .filter(Boolean)
      .slice(0, 50)
  },
})

async function giftCodeStatusAction(silent = false) {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    if (!silent) showAlert('请先选择账号', 'danger')
    return
  }
  try {
    const res = await api.get('/api/gift-code/status', { headers: { 'x-account-id': accountId } })
    const d = res.data?.data || null
    giftCodeStatus.value = d
    if (!silent && d) {
      const c = d.counts || {}
      giftCodeResult.value = `成功 ${c.ok || 0} / 已兑过 ${c.already || 0} / 无效 ${c.invalid || 0} / 待兑 ${c.pending || 0}`
    }
  }
  catch (e: any) {
    if (!silent) giftCodeResult.value = e?.response?.data?.error || e?.message || '读取失败(账号未运行?)'
  }
}

async function giftCodeAction() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  giftCodeBusy.value = true
  giftCodeResult.value = ''
  try {
    // 码之间有 9~14s 间隔(服务端按时间窗限流), 一次最多 10 个 → 最坏 ~150s
    const res = await api.post('/api/gift-code/redeem', {}, { headers: { 'x-account-id': accountId }, timeout: 240000 })
    const d = res.data?.data || {}
    if (apiError(res, res.data?.data)) {
      giftCodeResult.value = apiError(res, res.data?.data) || '失败'
      return
    }
    const parts = []
    if (d.redeemed?.length) parts.push(`兑成功 ${d.redeemed.length} 个`)
    if (d.already?.length) parts.push(`已兑过 ${d.already.length} 个`)
    if (d.invalid?.length) parts.push(`无效 ${d.invalid.length} 个`)
    if (d.failed?.length) parts.push(`失败 ${d.failed.length} 个`)
    if (d.stopped === 'queue_full') parts.push('请求队列满, 剩下的稍后再兑')
    giftCodeResult.value = parts.length ? parts.join('，') : (d.skipped === 'all_done' ? '全部领过了' : '没有待兑的码')
    await giftCodeStatusAction(true)
  }
  catch (e: any) {
    giftCodeResult.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    giftCodeBusy.value = false
  }
}

function giftCodeStatusLabel(c: any) {
  const map: Record<string, string> = { ok: '已兑', already: '已兑过', invalid: '无效', error: '失败', pending: '待兑' }
  return map[c?.status] || String(c?.status || '')
}

/** 稀有商店(2026-12-04): 每周一 00:00 重置, 只买金币位; 刷新只走广告(阶梯等待, 试出服务端认可的最短时长) */
const refreshShopBusy = ref(false)
const refreshShopResult = ref('')
const refreshShopStatus = ref<any>(null)

function formatResetTime(sec: number) {
  const v = Number(sec) || 0
  if (!v) return ''
  const d = new Date(v * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function refreshShopSlotLabel(g: any) {
  // 回包 #5 是单价(12-04 线上核对), 实扣 = 单价 × 数量
  const price = Number(g?.price) || 0
  const count = Number(g?.count) || 1
  const total = Number(g?.total) || price * count
  const cur = Number(g?.priceId) === 1004 ? '钻石' : '金币'
  const tail = count > 1 && price ? ` · 单价 ${price} ×${count} = ${total} ${cur}` : ` · ${total} ${cur}`
  return `${g?.name || `物品#${g?.itemId}`} ×${count}${tail}${g?.soldOut ? '（已售）' : ''}${g?.discount ? `（${g.discount}）` : ''}`
}

async function refreshShopStatusAction(silent = false) {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    if (!silent) showAlert('请先选择账号', 'danger')
    return
  }
  try {
    const res = await api.get('/api/refresh-shop/status', { headers: { 'x-account-id': accountId } })
    const d = res.data?.data || null
    refreshShopStatus.value = d
    if (!silent && d) {
      const st = d.state || {}
      const parts: string[] = []
      if (st.weekKey) parts.push(`本周 ${st.weekKey}`)
      if (st.nextResetAt) parts.push(`下次重置 ${formatResetTime(st.nextResetAt)}`)
      parts.push(st.weekDone ? '本周已买完' : '本周还没买完')
      if (st.adWaitMs) parts.push(`广告刷新实测等待 ${(st.adWaitMs / 1000).toFixed(1)}s`)
      if (st.adNoRefreshAt) parts.push('广告上报被接受但没换货(次数已扣)')
      refreshShopResult.value = parts.join('，')
    }
  }
  catch (e: any) {
    if (!silent) refreshShopResult.value = e?.response?.data?.error || e?.message || '读取失败(账号未运行?)'
  }
}

async function refreshShopAction() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  refreshShopBusy.value = true
  refreshShopResult.value = ''
  try {
    // 最多买 3 轮 + 广告阶梯等待(最长 ~32s), 给 180s
    const res = await api.post('/api/refresh-shop/run', {}, { headers: { 'x-account-id': accountId }, timeout: 180000 })
    const d = res.data?.data || {}
    if (apiError(res, res.data?.data)) {
      refreshShopResult.value = apiError(res, res.data?.data) || '失败'
      return
    }
    const parts: string[] = []
    const bought = Array.isArray(d.bought) ? d.bought : []
    if (bought.length) {
      const total = bought.reduce((s: number, x: any) => s + (Number(x.cost) || 0), 0)
      parts.push(`买到 ${bought.length} 格（金币 ${total}）`)
    }
    if (d.refreshed?.ok && d.refreshed.rotated) parts.push(`看广告刷新成功，等待 ${(Number(d.refreshed.waitedMs || 0) / 1000).toFixed(1)}s`)
    else if (d.refreshed?.ok) parts.push(`广告上报被接受但商店没换货（本周刷新次数已用掉，跳过广告对服务端无效）`)
    if (d.refreshed && !d.refreshed.ok) parts.push(`广告刷新失败 ${d.refreshed.error || ''}`.trim())
    if (d.stopped === 'gold_short') parts.push('金币不足，先不买了')
    if (d.stopped === 'queue_full') parts.push('请求队列满，稍后再试')
    if (d.skipped === 'week_done') parts.push('本周已经买完了')
    if (d.skipped === 'disabled') parts.push('开关已关闭')
    refreshShopResult.value = parts.length ? parts.join('，') : '本轮没有可买的格子'
    await refreshShopStatusAction(true)
  }
  catch (e: any) {
    refreshShopResult.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    refreshShopBusy.value = false
  }
}

/** 快乐不独享: 立即跑一次(领快乐值 + 领档位) */
const happyBusy = ref(false)
const happyResult = ref('')

async function happyAction() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  happyBusy.value = true
  happyResult.value = ''
  try {
    const res = await api.post('/api/activity/happy-share/run', {}, { headers: { 'x-account-id': accountId } })
    const d = res.data?.data || {}
    const err = apiError(res, d)
    if (err) {
      happyResult.value = err
      showAlert(`快乐不独享：${err}`, 'danger')
      return
    }
    const parts: string[] = []
    if (d.daily && d.daily.ok)
      parts.push(`快乐值 +${d.daily.gained}（现有 ${d.daily.happy}）`)
    else if (d.daily && d.daily.reason)
      parts.push(`快乐值未领：${d.daily.reason}`)
    if (d.tiers && d.tiers.claimed && d.tiers.claimed.length) {
      parts.push(...d.tiers.claimed.map((x: any) => `档位${x.tier}→${x.reward ? x.reward.name : '已发放'}`))
    }
    else if (d.tiers && d.tiers.reason) {
      parts.push(`无可领档位（快乐值 ${d.tiers.happy}）`)
    }
    happyResult.value = parts.join('；') || '本次没有可领取的内容'
  }
  catch (e: any) {
    happyResult.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    happyBusy.value = false
  }
}

/** 秋祈良愿: 立即祈愿 / 放一个烟花(手动试跑) */
const autumnBusy = ref('')
const autumnResult = ref('')
async function autumnAction(kind: 'claim' | 'firework') {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  autumnBusy.value = kind
  autumnResult.value = ''
  try {
    const url = kind === 'claim' ? '/api/activity/autumn-wish/claim' : '/api/activity/firework'
    const payload = kind === 'claim' ? {} : { mode: localAutomationSettings.value.fireworkMode }
    const res = await api.post(url, payload, { headers: { 'x-account-id': accountId } })
    const d = res.data?.data || {}
    const err = apiError(res, d)
    if (err) {
      autumnResult.value = err
      showAlert(`秋祈良愿：${err}`, 'danger')
      return
    }
    if (kind === 'claim') {
      if (d.skipped)
        autumnResult.value = `本次未领取：${d.reason || '无可领奖励'}`
      else if (d.ok)
        autumnResult.value = `已领取 ${(d.rewards || []).map((r: any) => r.name).join('、') || '(无回包)'}`
      else autumnResult.value = `领取失败：${d.reason || '未知'}`
    }
    else {
      autumnResult.value = d.ok
        ? `已在${d.mode === 'friend' ? '好友家' : '自己家'}放烟花${d.friendGid ? ` @${d.friendGid}` : ''}`
        : `放烟花失败：${d.reason || '未知'}`
    }
  }
  catch (e: any) {
    autumnResult.value = e?.response?.data?.error || e?.message || '请求失败(账号未运行?)'
  }
  finally {
    autumnBusy.value = ''
  }
}

/** 立即购买一次中级挑战书(手动, 便于当场看到成功/失败原因) */
async function buyBooksNow() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  buyBookRunning.value = true
  buyBookResult.value = ''
  try {
    const res = await api.post('/api/mall/buy-books', {
      force: true,
      count: localAutomationSettings.value.buyBookCount,
    }, { headers: { 'x-account-id': accountId } })
    const d = res.data?.data || {}
    if (apiError(res, res.data?.data)) {
      buyBookResult.value = apiError(res, res.data?.data) || '购买失败'
      return
    }
    const botPart = `机器人今日 ${d.todayBoughtByBot ?? d.bought ?? 0}/${d.target ?? '-'}`
    const gamePart = d.gameDailyLimit ? `，游戏侧已购 ${d.gameBought ?? 0}/${d.gameDailyLimit}` : ''
    if (d.boughtNow > 0) {
      buyBookResult.value = `本次购买 ${d.boughtNow} 本（${botPart}${gamePart}）`
    }
    else {
      buyBookResult.value = `未购买：${d.skipped || '未知原因'}（${botPart}${gamePart}）`
    }
  }
  catch (e: any) {
    buyBookResult.value = e?.response?.data?.error || e?.message || '购买失败（账号未运行？）'
  }
  finally {
    buyBookRunning.value = false
  }
}

/** 限时藏品礼包: 立即按服务端限购买满 + 买完开包 */
const limitedPackRunning = ref(false)
const limitedPackResult = ref('')
async function buyLimitedPacksNow() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId) {
    showAlert('请先选择账号', 'danger')
    return
  }
  limitedPackRunning.value = true
  limitedPackResult.value = ''
  try {
    const res = await api.post('/api/mall/buy-limited-packs', {}, { headers: { 'x-account-id': accountId } })
    if (apiError(res, res.data?.data)) {
      limitedPackResult.value = apiError(res, res.data?.data) || '购买失败'
      return
    }
    const d = res.data?.data || {}
    const parts = (d.goods || []).map((g: any) => g.bought > 0
      ? `${g.name} 买 ${g.bought} 个${g.opened ? `（开包 ${g.opened}）` : ''}`
      : `${g.name} 跳过：${g.skipped || '已达上限'}`)
    limitedPackResult.value = parts.length
      ? `${d.bought > 0 ? `本次共买 ${d.bought} 个` : '未购买'}｜${parts.join('；')}`
      : (d.skipped || '商城暂时没有藏品礼包')
  }
  catch (e: any) {
    limitedPackResult.value = e?.response?.data?.error || e?.message || '购买失败（账号未运行？）'
  }
  finally {
    limitedPackRunning.value = false
  }
}

const treasureRunning = ref(false)
async function runTreasureNow() {
  if (!currentAccountId.value)
    return
  treasureRunning.value = true
  try {
    const res = await api.post('/api/treasure/run-auto', {}, {
      headers: { 'x-account-id': currentAccountId.value },
      timeout: 180000,
    })
    if (res.data?.ok) {
      const d = res.data.data || {}
      if (d.skipped) {
        showAlert('自动夺宝开关未开启（请先勾选上面的"启用自动夺宝"）', 'danger')
      }
      else if (d.reason === 'no_book') {
        showAlert('没有可用的挑战书', 'danger')
      }
      else if (d.reason === 'no_target') {
        showAlert(`已查 ${d.friends} 位好友，暂无可夺宝藏`, 'primary')
      }
      else {
        showAlert(`自动夺宝完成：尝试 ${d.attempted} 次，成功 ${d.success}，未生效 ${d.noEffect}，失败 ${d.failed}`, 'primary')
      }
    }
    else {
      showAlert(apiError(res, res.data?.data) || '执行失败', 'danger')
    }
  }
  catch (e: any) {
    showAlert(e?.response?.data?.error || e?.message || '执行失败', 'danger')
  }
  finally {
    treasureRunning.value = false
  }
}

async function saveAutomationSettings() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || settingsLoading.value || settingsLoadError.value
    || String(settingStore.settingsAccountId) !== accountId) {
    return
  }
  const saveEpoch = accountSaveEpoch
  const requestId = ++automationSaveRequest
  const isCurrentSave = () => requestId === automationSaveRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
    && String(settingStore.settingsAccountId) === accountId

  automationSaving.value = true
  try {
    const fullSettings = buildCompleteSettingsPayload()
    const submitted = {
      strategy: cloneJsonValue(localStrategySettings.value),
      automation: cloneJsonValue(localAutomationSettings.value),
    }
    const res = await settingStore.saveSettings(accountId, fullSettings)
    if (!isCurrentSave() || res.stale)
      return
    if (res.ok) {
      syncLoadedSettings(submitted)
      showAlert('自动控制设置已保存', 'primary')

      // 如果启用了自动购买化肥，立即检测并购买
      if (localAutomationSettings.value.automation.fertilizer_buy_organic || localAutomationSettings.value.automation.fertilizer_buy_normal) {
        try {
          const buyRes = await api.post('/api/fertilizer/check-and-buy', {
            buyOrganic: localAutomationSettings.value.automation.fertilizer_buy_organic,
            buyNormal: localAutomationSettings.value.automation.fertilizer_buy_normal,
            organicCount: localAutomationSettings.value.fertilizerBuyOrganicCount,
            organicThresholdHours: localAutomationSettings.value.fertilizerBuyOrganicThresholdHours,
            normalCount: localAutomationSettings.value.fertilizerBuyNormalCount,
            normalThresholdHours: localAutomationSettings.value.fertilizerBuyNormalThresholdHours,
          }, {
            headers: { 'x-account-id': accountId },
          })
          if (!isCurrentSave())
            return
          if (buyRes.data?.ok) {
            const totalBought = (buyRes.data.organicBought || 0) + (buyRes.data.normalBought || 0)
            if (totalBought > 0) {
              showAlert(`已自动购买 ${totalBought} 个化肥`, 'primary')
            }
          }
        }
        catch (e) {
          console.error('检测购买化肥失败', e)
        }
      }

      // 如果启用了自动购买罐头，立即检测并购买(与化肥同构)
      if (localAutomationSettings.value.automation.ranch_can_buy_organic || localAutomationSettings.value.automation.ranch_can_buy_normal) {
        try {
          const canRes = await api.post('/api/ranch/cans/check-and-buy', {
            buyOrganic: localAutomationSettings.value.automation.ranch_can_buy_organic,
            buyNormal: localAutomationSettings.value.automation.ranch_can_buy_normal,
            organicCount: localAutomationSettings.value.automation.ranch_can_buy_organic_count,
            organicThresholdHours: localAutomationSettings.value.automation.ranch_can_buy_organic_threshold_hours,
            normalCount: localAutomationSettings.value.automation.ranch_can_buy_normal_count,
            normalThresholdHours: localAutomationSettings.value.automation.ranch_can_buy_normal_threshold_hours,
          }, {
            headers: { 'x-account-id': accountId },
          })
          if (!isCurrentSave())
            return
          if (canRes.data?.ok) {
            const totalBought = (canRes.data.organicBought || 0) + (canRes.data.normalBought || 0)
            if (totalBought > 0) {
              showAlert(`已自动购买 ${totalBought} 次罐头并灌进桶`, 'primary')
            }
          }
        }
        catch (e) {
          console.error('检测购买罐头失败', e)
        }
      }
    }
    else {
      if (res.refreshed)
        syncLoadedSettings(submitted)
      showAlert(`保存失败: ${res.error}`, 'danger')
    }
  }
  finally {
    if (requestId === automationSaveRequest)
      automationSaving.value = false
  }
}

// ==================== 用户与通知 ====================
const passwordSaving = ref(false)
const offlineSaving = ref(false)
const offlineTesting = ref(false)
let offlineSaveRequest = 0
let offlineTestRequest = 0

const passwordForm = ref({
  old: '',
  new: '',
  confirm: '',
})

const localOffline = ref({
  channel: 'webhook',
  reloginUrlMode: 'none',
  endpoint: '',
  token: '',
  title: '',
  msg: '',
  offlineDeleteSec: 0,
})

const channelOptions = [
  { label: 'Webhook(自定义接口)', value: 'webhook' },
  { label: 'Qmsg 酱', value: 'qmsg' },
  { label: 'Server 酱', value: 'serverchan' },
  { label: 'Push Plus', value: 'pushplus' },
  { label: 'Push Plus Hxtrip', value: 'pushplushxtrip' },
  { label: '钉钉', value: 'dingtalk' },
  { label: '企业微信', value: 'wecom' },
  { label: 'Bark', value: 'bark' },
  { label: 'Go-cqhttp', value: 'gocqhttp' },
  { label: 'OneBot', value: 'onebot' },
  { label: 'Atri', value: 'atri' },
  { label: 'PushDeer', value: 'pushdeer' },
  { label: 'iGot', value: 'igot' },
  { label: 'Telegram', value: 'telegram' },
  { label: '飞书', value: 'feishu' },
  { label: 'IFTTT', value: 'ifttt' },
  { label: '企业微信群机器人', value: 'wecombot' },
  { label: 'Discord', value: 'discord' },
  { label: 'WxPusher', value: 'wxpusher' },
]

const reloginUrlModeOptions = [
  { label: '不需要', value: 'none' },
  { label: 'QQ直链', value: 'qq_link' },
  { label: '二维码链接', value: 'qr_link' },
]

const CHANNEL_DOCS: Record<string, string> = {
  webhook: '',
  qmsg: 'https://qmsg.zendee.cn/',
  serverchan: 'https://sct.ftqq.com/',
  pushplus: 'https://www.pushplus.plus/',
  pushplushxtrip: 'https://pushplus.hxtrip.com/',
  dingtalk: 'https://open.dingtalk.com/document/group/custom-robot-access',
  wecom: 'https://guole.fun/posts/626/',
  wecombot: 'https://developer.work.weixin.qq.com/document/path/91770',
  bark: 'https://github.com/Finb/Bark',
  gocqhttp: 'https://docs.go-cqhttp.org/api/',
  onebot: 'https://docs.go-cqhttp.org/api/',
  atri: 'https://blog.tianli0.top/',
  pushdeer: 'https://www.pushdeer.com/',
  igot: 'https://push.hellyw.com/',
  telegram: 'https://core.telegram.org/bots',
  feishu: 'https://www.feishu.cn/hc/zh-CN/articles/360024984973',
  ifttt: 'https://ifttt.com/maker_webhooks',
  discord: 'https://discord.com/developers/docs/resources/webhook#execute-webhook',
  wxpusher: 'https://wxpusher.zjiecode.com/docs/#/',
}

const currentChannelDocUrl = computed(() => {
  const key = String(localOffline.value.channel || '').trim().toLowerCase()
  return CHANNEL_DOCS[key] || ''
})

function openChannelDocs() {
  const url = currentChannelDocUrl.value
  if (!url)
    return
  window.open(url, '_blank', 'noopener,noreferrer')
}

function syncLocalOfflineSettings() {
  if (settings.value?.offlineReminder) {
    localOffline.value = JSON.parse(JSON.stringify(settings.value.offlineReminder))
  }
}

async function handleChangePassword() {
  if (!passwordForm.value.old || !passwordForm.value.new) {
    showAlert('请填写完整', 'danger')
    return
  }
  if (passwordForm.value.new !== passwordForm.value.confirm) {
    showAlert('两次密码输入不一致', 'danger')
    return
  }
  if (passwordForm.value.new.length < 4) {
    showAlert('密码长度至少4位', 'danger')
    return
  }

  passwordSaving.value = true
  try {
    const res = await userStore.changePassword(passwordForm.value.old, passwordForm.value.new)

    if (res.ok) {
      showAlert('密码修改成功，请重新登录', 'primary')
      passwordForm.value = { old: '', new: '', confirm: '' }
      setTimeout(() => {
        userStore.logout()
        window.location.href = '/login'
      }, 1500)
    }
    else {
      showAlert(`修改失败: ${res.error || '未知错误'}`, 'danger')
    }
  }
  finally {
    passwordSaving.value = false
  }
}

async function handleSaveOffline() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || settingsLoading.value || settingsLoadError.value
    || String(settingStore.settingsAccountId) !== accountId) {
    showAlert(settingsLoadError.value || '设置尚未加载完成，请稍后重试', 'danger')
    return
  }
  const saveEpoch = accountSaveEpoch
  const requestId = ++offlineSaveRequest
  const snapshot = cloneJsonValue(localOffline.value)
  const isCurrentRequest = () => requestId === offlineSaveRequest
    && saveEpoch === accountSaveEpoch
    && String(currentAccountId.value || '') === accountId
    && String(settingStore.settingsAccountId) === accountId
    && !settingsLoadError.value
  offlineSaving.value = true
  try {
    const res = await settingStore.saveOfflineConfig(snapshot, accountId)

    if (res.stale || !isCurrentRequest())
      return
    if (res.ok) {
      showAlert('下线提醒设置已保存', 'primary')
    }
    else {
      showAlert(`保存失败: ${res.error || '未知错误'}`, 'danger')
    }
  }
  finally {
    if (isCurrentRequest())
      offlineSaving.value = false
  }
}

async function handleTestOffline() {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || settingsLoading.value || settingsLoadError.value
    || String(settingStore.settingsAccountId) !== accountId) {
    showAlert(settingsLoadError.value || '设置尚未加载完成，请稍后重试', 'danger')
    return
  }
  const saveEpoch = accountSaveEpoch
  const requestId = ++offlineTestRequest
  const snapshot = cloneJsonValue(localOffline.value)
  const isCurrentAccount = () => saveEpoch === accountSaveEpoch
    && requestId === offlineTestRequest
    && String(currentAccountId.value || '') === accountId
    && String(settingStore.settingsAccountId) === accountId
    && !settingsLoadError.value
  offlineTesting.value = true
  try {
    const { data } = await api.post('/api/settings/offline-reminder/test', snapshot, {
      headers: { 'x-account-id': accountId },
    })
    if (!isCurrentAccount())
      return
    if (data?.ok) {
      showAlert('测试消息发送成功', 'primary')
    }
    else {
      showAlert(`测试失败: ${data?.error || '未知错误'}`, 'danger')
    }
  }
  catch (e: any) {
    if (!isCurrentAccount())
      return
    const msg = e?.response?.data?.error || e?.message || '请求失败'
    showAlert(`测试失败: ${msg}`, 'danger')
  }
  finally {
    if (isCurrentAccount())
      offlineTesting.value = false
  }
}
// ===== 配置备份 / 恢复（迁移服务器用） =====
const toast = useToastStore()
const backupExporting = ref(false)
const backupImporting = ref(false)
const backupInfo = ref('')
const backupFileInput = ref<HTMLInputElement | null>(null)

/** 导出全部配置（下载 JSON） */
async function exportBackup() {
  backupExporting.value = true
  backupInfo.value = ''
  try {
    const res = await api.get('/api/backup/export')
    const data = res.data || {}
    const text = JSON.stringify(data, null, 2)
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    a.href = url
    a.download = `qq-farm-backup-${stamp}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    const n = data && data.files ? Object.keys(data.files).length : 0
    backupInfo.value = `已导出 ${n} 个配置文件（含账号 Code 与管理员密码哈希，请妥善保管）`
    toast.success('配置已导出')
  }
  catch (e: any) {
    backupInfo.value = `导出失败：${e?.response?.data?.error || e?.message || '未知错误'}`
    toast.error(backupInfo.value)
  }
  finally {
    backupExporting.value = false
  }
}

function pickBackupFile() {
  backupFileInput.value?.click()
}

/** 选择文件后：确认 → 上报导入（后端会先自动把当前数据快照到 data/backup-<时间>/） */
async function onBackupFileChange(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files && input.files[0]
  input.value = ''
  if (!file)
    return
  let payload: any = null
  try {
    payload = JSON.parse(await file.text())
  }
  catch {
    backupInfo.value = '所选文件不是合法的 JSON'
    toast.error(backupInfo.value)
    return
  }
  const ok = window.confirm(
    `将用「${file.name}」覆盖当前配置。\n\n`
    + `· 覆盖范围：store.json（全部配置）、accounts.json（账号+Code）、users.json、qcby-code.json、cards.json、card-claim.json\n`
    + `· 导入前会自动把当前数据备份到服务器 data/backup-<时间>/\n`
    + `· 导入后需要【重启服务】才能生效\n\n确定继续吗？`,
  )
  if (!ok)
    return
  backupImporting.value = true
  backupInfo.value = ''
  try {
    const res = await api.post('/api/backup/import', payload)
    const d = res.data || {}
    if (d.ok) {
      const written = (d.data && d.data.written) || []
      backupInfo.value = `导入成功：${written.join('、') || '（无）'}；请【重启服务】生效${
        d.data && d.data.backupDir ? `（旧数据已备份到 ${d.data.backupDir}）` : ''}`
      toast.success('导入成功，请重启服务')
    }
    else {
      backupInfo.value = `导入失败：${d.error || '未知原因'}`
      toast.error(backupInfo.value)
    }
  }
  catch (e: any) {
    backupInfo.value = `导入失败：${e?.response?.data?.error || e?.message || '未知错误'}`
    toast.error(backupInfo.value)
  }
  finally {
    backupImporting.value = false
  }
}
</script>

<template>
  <div class="settings-page">
    <div class="mb-4">
      <h1 class="text-2xl text-gray-900 font-bold dark:text-gray-100">
        设置
      </h1>
    </div>

    <div class="overflow-hidden border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-800">
      <nav class="grid grid-cols-2 gap-1 p-2 sm:flex sm:flex-wrap">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          class="min-w-0 flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-all sm:justify-start sm:px-4"
          :class="activeTab === tab.key
            ? 'text-white shadow-sm'
            : 'text-gray-600 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700'"
          :style="activeTab === tab.key ? { backgroundColor: 'var(--theme-primary)' } : {}"
          @click="activeTab = tab.key"
        >
          <div :class="tab.icon" />
          {{ tab.label }}
        </button>
      </nav>
    </div>

    <div class="pt-4">
      <!-- 账号管理 -->
      <div v-if="activeTab === 'account'" class="space-y-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
            账号管理
          </h3>
          <div class="flex flex-wrap gap-2">
            <BaseButton
              v-if="userStore.isAdmin"
              variant="secondary"
              size="sm"
              :disabled="stoppedAccountsCount === 0"
              @click="openClearStoppedConfirm"
            >
              <div class="i-carbon-trash-can mr-2" />
              <span class="hidden sm:inline">一键清理</span>
              <span class="sm:hidden">清理</span>
              ({{ stoppedAccountsCount }})
            </BaseButton>
            <BaseButton
              variant="primary"
              size="sm"
              :disabled="isAddAccountDisabled"
              :title="addAccountDisabledReason"
              @click="openAddModal"
            >
              <div class="i-carbon-add mr-2" />
              添加账号
            </BaseButton>
          </div>
        </div>

        <div v-if="accountsLoading && accounts.length === 0" class="py-8 text-center text-gray-500">
          <div i-svg-spinners-90-ring-with-bg class="mb-2 inline-block text-2xl" />
          <div>加载中...</div>
        </div>

        <div v-else-if="accounts.length === 0" class="rounded-lg bg-white py-12 text-center shadow dark:bg-gray-800">
          <div i-carbon-user-avatar class="mb-4 inline-block text-4xl text-gray-400" />
          <p class="mb-4 text-gray-500">
            暂无账号
          </p>
          <BaseButton
            variant="text"
            size="sm"
            :disabled="isAddAccountDisabled"
            :title="addAccountDisabledReason"
            @click="openAddModal"
          >
            立即添加
          </BaseButton>
        </div>

        <div v-else class="grid grid-cols-1 gap-4 lg:grid-cols-3 sm:grid-cols-2 xl:grid-cols-4">
          <div
            v-for="acc in accounts"
            :key="acc.id"
            class="cursor-pointer border rounded-lg bg-white p-3 shadow transition-all duration-200 dark:bg-gray-800 sm:p-4"
            :class="String(currentAccountId) === String(acc.id)
              ? 'ring-2'
              : 'border-transparent'"
            :style="String(currentAccountId) === String(acc.id)
              ? { borderColor: 'var(--theme-primary)', backgroundColor: 'rgba(var(--theme-primary-rgb, 59, 130, 246), 0.1)' }
              : {}"
            @click="selectAccount(acc)"
          >
            <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <div class="min-w-0 flex flex-1 items-center gap-3">
                <div class="h-10 w-10 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gray-100 sm:h-12 sm:w-12 dark:bg-gray-700">
                  <img v-if="getAccountQQUin(acc)" :src="getQQAvatarUrl(acc)" class="h-full w-full object-cover">
                  <div v-else class="i-carbon-user text-xl text-gray-400 sm:text-2xl" />
                </div>
                <div class="min-w-0 flex-1">
                  <h4 class="truncate text-base font-bold sm:text-lg">
                    {{ acc.name || acc.nick || acc.id }}
                  </h4>
                  <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <span
                      v-if="acc.platform"
                      class="rounded px-1.5 py-0.5 text-[10px] font-medium leading-tight"
                      :class="getPlatformClass(acc.platform)"
                    >
                      {{ getPlatformLabel(acc.platform) }}
                    </span>
                    <span class="truncate text-xs text-gray-500 sm:text-sm">
                      {{ getAccountQQUin(acc) || '未绑定' }}
                    </span>
                  </div>
                </div>
              </div>
              <div class="flex items-center justify-end gap-2 sm:flex-col sm:items-end">
                <span class="flex items-center gap-1 text-xs text-gray-500 sm:hidden">
                  <div class="h-2 w-2 rounded-full" :class="acc.running ? 'bg-green-500' : 'bg-gray-300'" />
                  {{ acc.running ? '运行中' : '已停止' }}
                </span>
                <BaseButton
                  variant="secondary"
                  size="sm"
                  class="border rounded-full shadow-sm transition-all duration-500 ease-in-out sm:w-20 active:scale-95"
                  :class="acc.running ? 'border-red-200 bg-red-50 text-red-600 hover:bg-red-100 focus:ring-red-500 active:border-red-300 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/30 dark:focus:ring-red-500 dark:active:border-red-700' : 'border-green-200 bg-green-50 text-green-600 hover:bg-green-100 focus:ring-green-500 active:border-green-300 dark:border-green-800 dark:bg-green-900/20 dark:text-green-400 dark:hover:bg-green-900/30 dark:focus:ring-green-500 dark:active:border-green-700'"
                  :disabled="!acc.running && isAccountOpsDisabled"
                  :title="!acc.running && isAccountOpsDisabled ? '账号已到期，无法启动账号' : ''"
                  @click.stop="toggleAccount(acc)"
                >
                  <div :class="acc.running ? 'i-carbon-stop-filled' : 'i-carbon-play-filled'" class="mr-1" />
                  {{ acc.running ? '停止' : '启动' }}
                </BaseButton>
              </div>
            </div>

            <div class="mt-3 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600 dark:bg-gray-900/40 dark:text-gray-300" @click.stop>
              <div class="flex items-center justify-between gap-3">
                <div>
                  <div class="font-medium">
                    踢下线后等待 Code
                  </div>
                  <div class="mt-0.5 text-[11px] text-gray-400">
                    开启后账号保持运行，重新获取 Code 后继续
                  </div>
                </div>
                <BaseSwitch
                  :model-value="!!acc.keepRunningOnKickout"
                  @update:model-value="value => toggleKickoutCodeRefresh(acc, !!value)"
                />
              </div>
              <div v-if="kickoutRefreshSavingIds.includes(String(acc.id))" class="mt-1 text-[11px] text-blue-500">
                保存中...
              </div>
            </div>

            <div class="mt-3 flex items-center justify-between border-t border-gray-100 pt-3 sm:mt-4 dark:border-gray-700 sm:pt-4">
              <div class="hidden items-center gap-2 text-sm text-gray-500 sm:flex">
                <span class="flex items-center gap-1">
                  <div class="h-2 w-2 rounded-full" :class="acc.running ? 'bg-green-500' : 'bg-gray-300'" />
                  {{ acc.running ? '运行中' : '已停止' }}
                </span>
              </div>

              <div class="flex flex-1 justify-end gap-1 sm:flex-initial sm:gap-2">
                <BaseButton
                  variant="ghost"
                  class="min-h-[36px] min-w-[36px] !p-2"
                  title="设置"
                  @click.stop="openSettings(acc)"
                >
                  <div i-carbon-settings />
                </BaseButton>
                <BaseButton
                  variant="ghost"
                  class="min-h-[36px] min-w-[36px] !p-2"
                  title="编辑"
                  @click.stop="openEditModal(acc)"
                >
                  <div i-carbon-edit />
                </BaseButton>
                <BaseButton
                  variant="ghost"
                  class="min-h-[36px] min-w-[36px] text-red-500 !p-2 dark:text-red-400 hover:text-red-600 dark:hover:text-red-300"
                  title="删除"
                  @click.stop="handleDelete(acc)"
                >
                  <div i-carbon-trash-can />
                </BaseButton>
              </div>
            </div>
          </div>
        </div>

        <AccountModal
          :show="showModal"
          :edit-data="editingAccount"
          @close="showModal = false"
          @saved="handleSaved"
        />

        <!-- 备份与恢复（迁移服务器） -->
        <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
          <div class="mb-1 flex items-center justify-between">
            <h2 class="text-base text-gray-900 font-semibold dark:text-white">
              备份与恢复
            </h2>
            <span class="text-xs text-gray-400">迁移服务器</span>
          </div>
          <p class="mb-1 text-xs text-gray-500 dark:text-gray-400">
            导出账号配置、账号 Code、用户、卡片及离线提醒等可恢复数据。
          </p>
          <p class="mb-2 text-xs text-gray-500 dark:text-gray-400">
            不包含日志、统计、好友缓存和游戏素材。新服务器需执行
            <code class="rounded bg-gray-100 px-1 dark:bg-gray-700">pnpm sync:game-config</code>。
          </p>
          <p class="mb-2 text-xs text-amber-600 dark:text-amber-400">
            导出文件包含敏感凭据，请妥善保管。
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <BaseButton variant="primary" size="sm" :loading="backupExporting" @click="exportBackup">
              导出配置
            </BaseButton>
            <BaseButton variant="secondary" size="sm" :loading="backupImporting" @click="pickBackupFile">
              导入配置
            </BaseButton>
            <input ref="backupFileInput" type="file" accept="application/json,.json" class="hidden" @change="onBackupFileChange">
          </div>
          <div v-if="backupInfo" class="mt-2 rounded bg-gray-50 px-2 py-1 text-xs text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
            {{ backupInfo }}
          </div>
        </div>

        <ConfirmModal
          :show="showDeleteConfirm"
          :loading="deleteLoading"
          title="删除账号"
          :message="accountToDelete ? `确定要删除账号 ${accountToDelete.name || accountToDelete.id} 吗?` : ''"
          confirm-text="删除"
          type="danger"
          @close="!deleteLoading && (showDeleteConfirm = false)"
          @cancel="!deleteLoading && (showDeleteConfirm = false)"
          @confirm="confirmDelete"
        />

        <ConfirmModal
          :show="showClearStoppedConfirm"
          :loading="clearStoppedLoading"
          title="一键清理已停止账号"
          :message="`确定要清理 ${stoppedAccountsCount} 个已停止的账号吗？此操作不可恢复！`"
          confirm-text="确认清理"
          type="danger"
          @close="!clearStoppedLoading && (showClearStoppedConfirm = false)"
          @cancel="!clearStoppedLoading && (showClearStoppedConfirm = false)"
          @confirm="confirmClearStopped"
        />
      </div>

      <!-- 策略设置 -->
      <div v-else-if="activeTab === 'strategy'" class="space-y-4">
        <div class="flex items-center justify-between">
          <h3 class="flex items-center gap-2 text-lg text-gray-900 font-bold dark:text-gray-100">
            <div class="i-fas-cog text-lg" />
            策略设置
            <span v-if="currentAccountName" class="ml-2 text-sm text-gray-500 font-normal dark:text-gray-400">
              ({{ currentAccountName }})
            </span>
          </h3>
        </div>

        <div v-if="settingsLoading" class="py-4 text-center text-gray-500">
          <div class="i-svg-spinners-ring-resize mx-auto mb-2 text-2xl" />
          <p>加载中...</p>
        </div>

        <div v-else-if="!currentAccountId" class="py-8 text-center text-gray-500">
          <div class="i-carbon-settings-adjust mx-auto mb-2 text-3xl text-gray-400" />
          <p>请先选择账号</p>
        </div>

        <div v-else-if="settingsLoadError" class="border border-red-200 rounded-lg bg-red-50 p-4 text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="text-sm font-semibold">
                策略设置加载失败
              </div>
              <div class="mt-1 break-words text-xs">
                {{ settingsLoadError }}
              </div>
              <div class="mt-1 text-xs opacity-80">
                为避免覆盖服务端数据，加载成功前表单不可编辑或保存。
              </div>
            </div>
            <BaseButton variant="secondary" size="sm" :loading="settingsLoading" @click="retrySettingsLoad">
              重试加载
            </BaseButton>
          </div>
        </div>

        <div v-else class="space-y-4">
          <!-- 农场/牧场子页签: 拆分后各管各的, 保存按钮两边各自独立 -->
          <div class="flex flex-wrap gap-2">
            <button
              class="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors"
              :class="strategySubTab === 'farm'
                ? 'text-white shadow-md'
                : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
              :style="strategySubTab === 'farm' ? { backgroundColor: 'var(--theme-primary)' } : {}"
              @click="strategySubTab = 'farm'"
            >
              <div class="i-carbon-sprout text-lg" />
              <span>农场策略</span>
            </button>
            <button
              class="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors"
              :class="strategySubTab === 'ranch'
                ? 'text-white shadow-md'
                : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
              :style="strategySubTab === 'ranch' ? { backgroundColor: 'var(--theme-primary)' } : {}"
              @click="strategySubTab = 'ranch'"
            >
              <div class="i-fas-paw text-lg" />
              <span>牧场策略</span>
            </button>
          </div>

          <template v-if="strategySubTab === 'farm'">
            <div class="grid grid-cols-1 gap-3 md:grid-cols-2 sm:grid-cols-2">
              <BaseSelect
                v-model="localStrategySettings.plantingStrategy"
                label="种植策略"
                :options="plantingStrategyOptions"
              />
              <BaseSelect
                v-if="localStrategySettings.plantingStrategy === 'preferred'"
                v-model="localStrategySettings.preferredSeedId"
                label="优先种植种子"
                :options="preferredSeedOptions"
              />
              <BaseSelect
                v-else-if="localStrategySettings.plantingStrategy === 'bag_priority' && localStrategySettings.bagSeedFallbackStrategy === 'preferred'"
                v-model="localStrategySettings.preferredSeedId"
                label="优先种植种子"
                :options="preferredSeedOptions"
              />
              <div v-else class="flex flex-col gap-1.5">
                <label class="text-sm text-gray-700 font-medium dark:text-gray-300">
                  {{ localStrategySettings.plantingStrategy === 'bag_priority' ? '第二优先策略预览' : '策略选种预览' }}
                </label>
                <div
                  class="w-full flex items-center justify-between border border-gray-200 rounded-lg bg-gray-50 px-3 py-2 text-gray-500 dark:border-gray-600 dark:bg-gray-800/50 dark:text-gray-400"
                >
                  <span class="truncate">{{ strategyPreviewLabel ?? '加载中...' }}</span>
                  <div class="i-carbon-chevron-down shrink-0 text-lg text-gray-400" />
                </div>
              </div>
            </div>

            <!-- 图鉴激活计划(2026-12-08): 未激活的图鉴优先种, 一次只买 1 颗、只种 1 块 -->
            <div class="border border-emerald-200 rounded-lg bg-emerald-50/70 p-3 space-y-3 dark:border-emerald-800/50 dark:bg-emerald-900/20">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div class="text-sm text-emerald-900 font-semibold dark:text-emerald-200">
                    图鉴激活计划
                  </div>
                  <p class="mt-1 text-xs text-emerald-700/90 dark:text-emerald-300/90">
                    空地优先种「图鉴里还没激活」的作物。每个目标只买 <span class="font-semibold">1 颗</span>种子、只占 <span class="font-semibold">1 块</span>地；
                    同一个目标种过一次就不再种 —— 图鉴要<span class="font-semibold">收到手</span>才激活，反复种是白花钱。黄金图鉴多半没有种子，只能靠种基础作物赌变异。
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    class="rounded bg-emerald-100 px-2 py-1 text-xs text-emerald-700 transition dark:bg-emerald-900/50 hover:bg-emerald-200 dark:text-emerald-300"
                    :disabled="illustratedPlanBusy"
                    @click="illustratedPlanAction('status')"
                  >
                    {{ illustratedPlanBusy ? '查询中...' : '查看未激活' }}
                  </button>
                  <button
                    class="rounded bg-emerald-600 px-2 py-1 text-xs text-white transition hover:bg-emerald-700"
                    :class="illustratedPlanBusy ? 'opacity-60' : ''"
                    :disabled="illustratedPlanBusy"
                    @click="illustratedPlanAction('run')"
                  >
                    手动种一个
                  </button>
                  <button
                    class="rounded bg-emerald-100 px-2 py-1 text-xs text-emerald-700 transition dark:bg-emerald-900/50 hover:bg-emerald-200 dark:text-emerald-300"
                    :disabled="illustratedPlanBusy"
                    @click="illustratedPlanAction('sync')"
                  >
                    同步已激活
                  </button>
                </div>
              </div>

              <BaseSelect
                v-model="localStrategySettings.illustratedPlanMode"
                label="计划范围"
                :options="illustratedPlanModeOptions"
              />

              <div v-if="illustratedPlanError" class="text-xs text-red-600 dark:text-red-400">
                {{ illustratedPlanError }}
              </div>
              <div v-else-if="illustratedPlanMsg" class="text-xs text-emerald-800 dark:text-emerald-200">
                {{ illustratedPlanMsg }}
              </div>

              <div v-if="illustratedPlanStats.length" class="space-y-1">
                <div
                  v-for="row in illustratedPlanStats"
                  :key="row.label"
                  class="flex flex-wrap items-baseline gap-2 text-xs text-emerald-800 dark:text-emerald-200"
                >
                  <span class="font-semibold">{{ row.label }}</span>
                  <span class="text-emerald-700/90 dark:text-emerald-300/90">{{ row.value }}</span>
                </div>
              </div>

              <div v-if="illustratedPlanTop.length" class="grid gap-2 lg:grid-cols-3 sm:grid-cols-2">
                <div
                  v-for="t in illustratedPlanTop"
                  :key="t.key"
                  class="border border-emerald-200 rounded-lg bg-white p-2 dark:border-emerald-700/50 dark:bg-gray-800"
                >
                  <div class="flex items-center justify-between gap-1.5">
                    <span class="truncate text-sm text-gray-800 font-medium dark:text-gray-200">{{ t.name }}</span>
                    <span
                      class="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                      :class="t.tag === '直接种'
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                        : t.tag === '等变异'
                          ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
                          : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'"
                    >
                      {{ t.tag }}
                    </span>
                  </div>
                  <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    <span v-if="t.inBag > 0">背包 {{ t.inBag }} 颗</span>
                    <span v-else-if="t.price > 0">{{ t.price }} 金/颗</span>
                    <span v-if="t.blocked" class="text-rose-600 dark:text-rose-400"> · {{ t.blocked }}</span>
                  </div>
                </div>
              </div>
              <div v-else-if="illustratedPlanData && illustratedPlanData.enabled" class="py-2 text-center text-xs text-emerald-700 dark:text-emerald-300">
                没有待种目标（未激活的都种过了，或者都被卡住了）
              </div>
            </div>

            <div v-if="localStrategySettings.plantingStrategy === 'bag_priority'" class="space-y-3">
              <BaseSelect
                v-model="localStrategySettings.bagSeedFallbackStrategy"
                label="第二优先策略"
                :options="BAG_FALLBACK_STRATEGY_OPTIONS"
              />
              <div class="border border-amber-200 rounded-lg bg-amber-50/70 p-3 space-y-3 dark:border-amber-800/50 dark:bg-amber-900/20">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div class="text-sm text-amber-900 font-semibold dark:text-amber-200">
                      背包种子优先顺序
                    </div>
                    <p class="mt-1 text-xs text-amber-700/90 dark:text-amber-300/90">
                      默认优先 2x2 作物；调整后按下方顺序种植，标记排外的种子不会被自动种植。
                    </p>
                  </div>
                  <button
                    class="rounded bg-amber-100 px-2 py-1 text-xs text-amber-700 transition dark:bg-amber-900/50 hover:bg-amber-200 dark:text-amber-300 dark:hover:bg-amber-900/70"
                    @click="resetBagSeedPriority"
                  >
                    重置顺序
                  </button>
                </div>
                <div v-if="bagSeedsLoading" class="py-4 text-center text-sm text-amber-700 dark:text-amber-300">
                  加载中...
                </div>
                <div v-else-if="bagSeedsError" class="py-4 text-center text-sm text-red-600 dark:text-red-400">
                  {{ bagSeedsError }}
                </div>
                <div v-else-if="bagSeeds.length === 0" class="py-4 text-center text-sm text-amber-700 dark:text-amber-300">
                  背包中暂无可用种子
                </div>
                <div v-else class="grid gap-2 lg:grid-cols-3 sm:grid-cols-2">
                  <div
                    v-for="(seed, index) in sortedBagSeeds"
                    :key="seed.seedId"
                    class="flex items-center gap-2 border border-amber-200 rounded-lg bg-white p-2 dark:border-amber-700/50 dark:bg-gray-800"
                    :class="isBagSeedExcluded(seed.seedId) ? 'opacity-70' : ''"
                    draggable="true"
                    @dragstart="startBagSeedDrag(seed.seedId, $event)"
                    @dragover.prevent="dragOverBagSeed(seed.seedId, $event)"
                    @drop="dropBagSeed(seed.seedId, $event)"
                  >
                    <div class="h-8 w-8 flex shrink-0 items-center justify-center rounded bg-amber-100 text-xs text-amber-700 font-bold dark:bg-amber-900/50 dark:text-amber-300">
                      {{ index + 1 }}
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="min-w-0 flex items-center gap-1.5">
                        <span class="truncate text-sm text-gray-800 font-medium dark:text-gray-200">
                          {{ seed.name }}
                        </span>
                        <span v-if="isBagSeedExcluded(seed.seedId)" class="shrink-0 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                          已排外
                        </span>
                      </div>
                      <div class="text-xs text-gray-500 dark:text-gray-400">
                        数量: {{ seed.count }} | 等级: {{ seed.requiredLevel }} | 占地: {{ seed.plantSize }}x{{ seed.plantSize }}
                      </div>
                    </div>
                    <button
                      class="h-8 flex shrink-0 items-center gap-1 rounded px-2 text-xs transition"
                      :class="isBagSeedExcluded(seed.seedId)
                        ? 'bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-900/40 dark:text-rose-300 dark:hover:bg-rose-900/60'
                        : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'"
                      :title="isBagSeedExcluded(seed.seedId) ? '取消种植排外' : '加入种植排外'"
                      @click.stop="toggleBagSeedExcluded(seed)"
                    >
                      <div :class="isBagSeedExcluded(seed.seedId) ? 'i-carbon-checkmark text-sm' : 'i-carbon-subtract-alt text-sm'" />
                      <span>{{ isBagSeedExcluded(seed.seedId) ? '取消' : '排外' }}</span>
                    </button>
                    <div class="flex shrink-0 flex-col gap-1">
                      <button
                        class="rounded p-1 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        :disabled="index === 0"
                        @click="moveBagSeed(seed.seedId, -1)"
                      >
                        <div class="i-carbon-arrow-up text-sm" />
                      </button>
                      <button
                        class="rounded p-1 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        :disabled="index === sortedBagSeeds.length - 1"
                        @click="moveBagSeed(seed.seedId, 1)"
                      >
                        <div class="i-carbon-arrow-down text-sm" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 巡查频率(农场 3 套节奏, 牧场的在牧场子页签) -->
            <div class="border border-gray-200 rounded-lg bg-white p-4 space-y-4 dark:border-gray-700 dark:bg-gray-800">
              <div>
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  巡查频率
                </h4>
                <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  每种巡查在最小与最大秒数之间随机执行。
                </p>
              </div>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-900/40">
                  <div class="mb-2 flex items-center gap-2 text-sm text-gray-700 font-medium dark:text-gray-300">
                    <div class="i-carbon-sprout text-green-600 dark:text-green-400" />
                    农场巡查
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.farmMin" label="最小 (秒)" type="number" min="1" />
                    <BaseInput v-model.number="localStrategySettings.intervals.farmMax" label="最大 (秒)" type="number" min="1" />
                  </div>
                </div>
                <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-900/40">
                  <div class="mb-2 flex items-center gap-2 text-sm text-gray-700 font-medium dark:text-gray-300">
                    <div class="i-carbon-collaborate text-blue-600 dark:text-blue-400" />
                    帮助巡查
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.helpMin" label="最小 (秒)" type="number" min="1" />
                    <BaseInput v-model.number="localStrategySettings.intervals.helpMax" label="最大 (秒)" type="number" min="1" />
                  </div>
                </div>
                <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-900/40">
                  <div class="mb-2 flex items-center gap-2 text-sm text-gray-700 font-medium dark:text-gray-300">
                    <div class="i-carbon-crop-growth text-amber-600 dark:text-amber-400" />
                    偷菜巡查
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.stealMin" label="最小 (秒)" type="number" min="1" />
                    <BaseInput v-model.number="localStrategySettings.intervals.stealMax" label="最大 (秒)" type="number" min="1" />
                  </div>
                </div>
              </div>

              <div class="border-t pt-4 dark:border-gray-700">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <BaseSwitch
                    v-model="localStrategySettings.friendQuietHours.enabled"
                    label="启用好友互动静默时段"
                  />
                  <div class="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 sm:flex">
                    <input
                      v-model="localStrategySettings.friendQuietHours.start"
                      type="time"
                      aria-label="静默开始时间"
                      class="min-w-0 w-full border border-gray-200 rounded-md bg-white px-3 py-2 text-sm sm:w-32 dark:border-gray-600 dark:bg-gray-800 dark:text-white disabled:opacity-50"
                      :disabled="!localStrategySettings.friendQuietHours.enabled"
                    >
                    <span class="text-sm text-gray-400">至</span>
                    <input
                      v-model="localStrategySettings.friendQuietHours.end"
                      type="time"
                      aria-label="静默结束时间"
                      class="min-w-0 w-full border border-gray-200 rounded-md bg-white px-3 py-2 text-sm sm:w-32 dark:border-gray-600 dark:bg-gray-800 dark:text-white disabled:opacity-50"
                      :disabled="!localStrategySettings.friendQuietHours.enabled"
                    >
                  </div>
                </div>
              </div>
            </div>

            <div class="border border-gray-200 rounded-lg bg-white p-4 space-y-3 dark:border-gray-700 dark:bg-gray-800">
              <h4 class="text-sm text-gray-700 font-medium dark:text-gray-300">
                种植与偷菜延迟
              </h4>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
                <BaseSwitch
                  v-model="localStrategySettings.plantOrderRandom"
                  label="种植顺序随机"
                />
                <BaseInput
                  v-model.number="localStrategySettings.plantDelaySeconds"
                  label="种植延迟 (秒)"
                  type="number"
                  min="0"
                />
                <BaseInput
                  v-model.number="localStrategySettings.stealDelaySeconds"
                  label="偷菜延迟 (秒)"
                  type="number"
                  min="0"
                />
              </div>
            </div>

            <div class="flex justify-end gap-2 border-t pt-3 dark:border-gray-700">
              <BaseButton
                variant="primary"
                size="sm"
                :loading="strategySaving"
                @click="saveStrategySettings"
              >
                保存策略设置
              </BaseButton>
            </div>
          </template>

          <template v-else>
            <!-- ===== 牧场幼崽策略(与农场"种植策略"完全同构) ===== -->
            <!-- 牧场图鉴激活计划(2026-12-08): 普通图鉴优先养未激活的动物, 巨大图鉴按重量档位放巨大幼崽 -->
            <div class="border border-teal-200 rounded-lg bg-teal-50/70 p-3 space-y-3 dark:border-teal-800/50 dark:bg-teal-900/20">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div class="text-sm text-teal-900 font-semibold dark:text-teal-200">
                    牧场图鉴激活计划
                  </div>
                  <p class="mt-1 text-xs text-teal-700/90 dark:text-teal-300/90">
                    优先处理「图鉴里还没激活」的目标。<span class="font-semibold">普通图鉴</span>：一个目标只买 <span class="font-semibold">1 只</span>幼崽、只占 1 个栏位，养过一次就不再买（图鉴要收到手才激活）。
                    <span class="font-semibold">巨大图鉴</span>：重量分档位，下一档没到就放 1 只巨大幼崽涨重量分，到了就停 —— 巨大幼崽只能靠变异，有才放。
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    class="rounded bg-teal-100 px-2 py-1 text-xs text-teal-700 transition dark:bg-teal-900/50 hover:bg-teal-200 dark:text-teal-300"
                    :disabled="ranchPlanBusy"
                    @click="ranchPlanAction('status')"
                  >
                    {{ ranchPlanBusy ? '查询中...' : '查看未激活' }}
                  </button>
                  <button
                    class="rounded bg-teal-600 px-2 py-1 text-xs text-white transition hover:bg-teal-700"
                    :class="ranchPlanBusy ? 'opacity-60' : ''"
                    :disabled="ranchPlanBusy"
                    @click="ranchPlanAction('run')"
                  >
                    手动做一次
                  </button>
                  <button
                    class="rounded bg-teal-100 px-2 py-1 text-xs text-teal-700 transition dark:bg-teal-900/50 hover:bg-teal-200 dark:text-teal-300"
                    :disabled="ranchPlanBusy"
                    @click="ranchPlanAction('sync')"
                  >
                    同步已激活
                  </button>
                </div>
              </div>

              <BaseSelect
                v-model="localStrategySettings.ranchIllustratedPlanMode"
                label="计划范围"
                :options="ranchIllustratedPlanOptions"
              />

              <div v-if="ranchPlanError" class="text-xs text-red-600 dark:text-red-400">
                {{ ranchPlanError }}
              </div>
              <div v-else-if="ranchPlanMsg" class="text-xs text-teal-800 dark:text-teal-200">
                {{ ranchPlanMsg }}
              </div>

              <div v-if="ranchPlanStats.length" class="space-y-1">
                <div
                  v-for="row in ranchPlanStats"
                  :key="row.label"
                  class="flex flex-wrap items-baseline gap-2 text-xs text-teal-800 dark:text-teal-200"
                >
                  <span class="font-semibold">{{ row.label }}</span>
                  <span class="text-teal-700/90 dark:text-teal-300/90">{{ row.value }}</span>
                </div>
              </div>

              <div v-if="ranchPlanTop.length" class="grid gap-2 lg:grid-cols-3 sm:grid-cols-2">
                <div
                  v-for="t in ranchPlanTop"
                  :key="t.key"
                  class="border border-teal-200 rounded-lg bg-white p-2 dark:border-teal-700/50 dark:bg-gray-800"
                >
                  <div class="flex items-center justify-between gap-1.5">
                    <span class="truncate text-sm text-gray-800 font-medium dark:text-gray-200">{{ t.name }}</span>
                    <span class="shrink-0 rounded bg-teal-100 px-1.5 py-0.5 text-[10px] text-teal-700 dark:bg-teal-900/40 dark:text-teal-300">
                      {{ t.tag }}
                    </span>
                  </div>
                  <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    <span v-if="t.price > 0">{{ t.price }} 金券/只</span>
                    <span v-if="t.blocked" class="text-rose-600 dark:text-rose-400"> · {{ t.blocked }}</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="border border-amber-200 rounded-lg bg-amber-50/40 p-4 space-y-3 dark:border-amber-800/50 dark:bg-amber-900/10">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h4 class="flex items-center gap-1.5 text-sm text-amber-900 font-semibold dark:text-amber-200">
                    <div class="i-fas-paw" />
                    牧场幼崽购买策略
                  </h4>
                  <p class="mt-1 text-xs text-amber-700/90 dark:text-amber-300/90">
                    与上面的农场种植策略相互独立。指标口径与「全部作物」一致：经验/时、普通肥经验/时、净利润/时、普通肥净利润/时。
                  </p>
                </div>
              </div>

              <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                <BaseSelect
                  v-model="localStrategySettings.ranchCubStrategy"
                  label="幼崽策略"
                  :options="ranchCubStrategyOptions"
                />
                <div class="flex flex-col gap-1.5">
                  <label class="text-sm text-gray-700 font-medium dark:text-gray-300">
                    {{ localStrategySettings.ranchCubStrategy === 'bag_priority' ? '第二优先策略预览' : '策略选崽预览' }}
                  </label>
                  <div
                    class="w-full flex items-center justify-between border border-gray-200 rounded-lg bg-gray-50 px-3 py-2 text-gray-500 dark:border-gray-600 dark:bg-gray-800/50 dark:text-gray-400"
                    :class="ranchCubPreviewLabel && (ranchCubPreviewLabel.startsWith('预览不可用') || ranchCubPreviewLabel.startsWith('加载中')) ? 'border-amber-200 bg-amber-50 text-amber-600 dark:border-amber-800/50 dark:bg-amber-900/20 dark:text-amber-300' : ''"
                  >
                    <span class="truncate">{{ ranchCubPreviewLabel ?? '加载中...' }}</span>
                    <div class="i-carbon-chevron-down shrink-0 text-lg text-gray-400" />
                  </div>
                </div>
              </div>

              <!-- 与农场"背包种子优先 → 第二优先策略"一一对应 -->
              <BaseSelect
                v-if="localStrategySettings.ranchCubStrategy === 'bag_priority'"
                v-model="localStrategySettings.ranchCubFallbackStrategy"
                label="第二优先策略"
                :options="ranchCubFallbackStrategyOptions"
              />

              <!-- 背包幼崽优先顺序 —— 与农场"背包种子优先顺序"逐项同构:
                 列表内容 = 背包里实际有的幼崽; 拖拽/上下调整入栏顺序; 可排外(不买也不入栏) -->
              <div v-if="localStrategySettings.ranchCubStrategy === 'bag_priority'" class="border border-amber-200 rounded-lg bg-amber-50/70 p-3 space-y-3 dark:border-amber-800/50 dark:bg-amber-900/20">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div class="text-sm text-amber-900 font-semibold dark:text-amber-200">
                      背包幼崽优先顺序
                    </div>
                    <p class="mt-1 text-xs text-amber-700/90 dark:text-amber-300/90">
                      背包里有多少就按下方顺序入栏多少；背包用完才按第二优先策略从商店购买。标记排外的幼崽不买也不入栏。
                    </p>
                  </div>
                  <button
                    class="rounded bg-amber-100 px-2 py-1 text-xs text-amber-700 transition dark:bg-amber-900/50 hover:bg-amber-200 dark:text-amber-300 dark:hover:bg-amber-900/70"
                    @click="resetRanchCubPriority"
                  >
                    重置顺序
                  </button>
                </div>
                <div v-if="ranchCubsLoading" class="py-4 text-center text-sm text-amber-700 dark:text-amber-300">
                  加载中...
                </div>
                <div v-else-if="ranchCubsError" class="py-4 text-center text-sm text-red-600 dark:text-red-400">
                  {{ ranchCubsError }}
                </div>
                <div v-else-if="ranchCubs.length === 0" class="py-4 text-center text-sm text-amber-700 dark:text-amber-300">
                  背包中暂无幼崽（背包用完后将按第二优先策略从商店购买）
                </div>
                <div v-else class="grid gap-2 lg:grid-cols-3 sm:grid-cols-2">
                  <div
                    v-for="(cub, index) in sortedRanchCubs"
                    :key="cub.animalId"
                    class="flex items-center gap-2 border border-amber-200 rounded-lg bg-white p-2 dark:border-amber-700/50 dark:bg-gray-800"
                    :class="isRanchCubExcluded(cub.animalId) ? 'opacity-70' : ''"
                  >
                    <div class="flex shrink-0 items-center gap-1">
                      <img
                        v-if="cub.image"
                        :src="cub.image"
                        :alt="cub.name"
                        class="h-8 w-8 rounded object-contain"
                        @error="($event.target as HTMLImageElement).style.display = 'none'"
                      >
                      <div class="h-8 w-8 flex shrink-0 items-center justify-center rounded bg-amber-100 text-xs text-amber-700 font-bold dark:bg-amber-900/50 dark:text-amber-300">
                        {{ index + 1 }}
                      </div>
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="min-w-0 flex items-center gap-1.5">
                        <span class="truncate text-sm text-gray-800 font-medium dark:text-gray-200">
                          {{ cub.name }}
                        </span>
                        <!-- 窝/棚角标(与 Ranch.vue 商店同款: 窝绿/棚橙; 60xxx=窝小动物, 70xxx=棚大动物) -->
                        <span
                          class="shrink-0 rounded px-1 py-0.5 text-[10px]"
                          :class="ranchCubHousingOf(cub.animalId) === 'pen'
                            ? 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300'
                            : 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'"
                        >{{ ranchCubHousingOf(cub.animalId) === 'pen' ? '棚' : '窝' }}</span>
                        <span v-if="isRanchCubExcluded(cub.animalId)" class="shrink-0 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                          已排外
                        </span>
                      </div>
                      <div class="text-xs text-gray-500 dark:text-gray-400">
                        数量: {{ cub.count }}
                      </div>
                    </div>
                    <button
                      class="h-8 flex shrink-0 items-center gap-1 rounded px-2 text-xs transition"
                      :class="isRanchCubExcluded(cub.animalId)
                        ? 'bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-900/40 dark:text-rose-300 dark:hover:bg-rose-900/60'
                        : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'"
                      :title="isRanchCubExcluded(cub.animalId) ? '取消入栏排外' : '加入入栏排外'"
                      @click.stop="toggleRanchCubExcluded(cub.animalId)"
                    >
                      <div :class="isRanchCubExcluded(cub.animalId) ? 'i-carbon-checkmark text-sm' : 'i-carbon-subtract-alt text-sm'" />
                      <span>{{ isRanchCubExcluded(cub.animalId) ? '取消' : '排外' }}</span>
                    </button>
                    <div class="flex shrink-0 flex-col gap-1">
                      <button
                        class="rounded p-1 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        :disabled="index === 0"
                        @click="moveRanchCub(cub.animalId, -1)"
                      >
                        <div class="i-carbon-arrow-up text-sm" />
                      </button>
                      <button
                        class="rounded p-1 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        :disabled="index === sortedRanchCubs.length - 1"
                        @click="moveRanchCub(cub.animalId, 1)"
                      >
                        <div class="i-carbon-arrow-down text-sm" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 巡查频率(牧场 3 套节奏, 农场的在农场子页签) -->
            <div class="border border-gray-200 rounded-lg bg-white p-4 space-y-4 dark:border-gray-700 dark:bg-gray-800">
              <div>
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  巡查频率
                </h4>
                <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  每种巡查在最小与最大秒数之间随机执行。
                </p>
              </div>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
                <!-- 牧场巡查: 与农场同构, 拆成三套独立节奏 -->
                <div class="rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
                  <div class="mb-2 flex items-center gap-2 text-sm text-amber-700 font-medium dark:text-amber-300">
                    <div class="i-fas-paw text-base" />
                    牧场巡查（收获/收蛋/催产/入栏/买幼崽/牧草机）
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchMin" label="最小 (秒)" type="number" min="5" />
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchMax" label="最大 (秒)" type="number" min="5" />
                  </div>
                  <p class="mt-1.5 text-[10px] text-amber-600/80 dark:text-amber-400/80">
                    与农场巡查一致（默认 20~25 秒）。倒计时一到点会立即执行，不用等这一轮。
                  </p>
                </div>
                <div class="rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
                  <div class="mb-2 flex items-center gap-2 text-sm text-amber-700 font-medium dark:text-amber-300">
                    <div class="i-carbon-task text-base" />
                    牧场日常（任务/游商/清理/建筑/地块/出售）
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchDailyMin" label="最小 (秒)" type="number" min="5" />
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchDailyMax" label="最大 (秒)" type="number" min="5" />
                  </div>
                  <p class="mt-1.5 text-[10px] text-amber-600/80 dark:text-amber-400/80">
                    这些是低频操作，默认 600~900 秒，没必要跟着巡查一起跑。
                  </p>
                </div>
                <div class="rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
                  <div class="mb-2 flex items-center gap-2 text-sm text-amber-700 font-medium dark:text-amber-300">
                    <div class="i-carbon-grab text-base" />
                    牧场偷取（偷好友产物）
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchStealMin" label="最小 (秒)" type="number" min="5" />
                    <BaseInput v-model.number="localStrategySettings.intervals.ranchStealMax" label="最大 (秒)" type="number" min="5" />
                  </div>
                  <p class="mt-1.5 text-[10px] text-amber-600/80 dark:text-amber-400/80">
                    与「偷菜巡查」同频（默认 20~25 秒）。每家好友每天只偷一次。
                  </p>
                </div>
              </div>
            </div>

            <div class="flex justify-end gap-2 border-t pt-3 dark:border-gray-700">
              <BaseButton
                variant="primary"
                size="sm"
                :loading="strategySaving"
                @click="saveStrategySettings"
              >
                保存策略设置
              </BaseButton>
            </div>
          </template>
        </div>
      </div>

      <!-- 自动控制 -->
      <div v-else-if="activeTab === 'automation'" class="space-y-4">
        <div class="flex items-center justify-between">
          <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
            自动控制
            <span v-if="currentAccountName" class="ml-2 text-sm text-gray-500 font-normal dark:text-gray-400">
              ({{ currentAccountName }})
            </span>
          </h3>
        </div>

        <div v-if="settingsLoading" class="py-4 text-center text-gray-500">
          <div class="i-svg-spinners-ring-resize mx-auto mb-2 text-2xl" />
          <p>加载中...</p>
        </div>

        <div v-else-if="!currentAccountId" class="py-8 text-center text-gray-500">
          <div class="i-carbon-settings-adjust mx-auto mb-2 text-3xl text-gray-400" />
          <p>请先选择账号</p>
        </div>

        <div v-else-if="settingsLoadError" class="border border-red-200 rounded-lg bg-red-50 p-4 text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="text-sm font-semibold">
                自动控制设置加载失败
              </div>
              <div class="mt-1 break-words text-xs">
                {{ settingsLoadError }}
              </div>
              <div class="mt-1 text-xs opacity-80">
                为避免覆盖服务端数据，加载成功前表单不可编辑或保存。
              </div>
            </div>
            <BaseButton variant="secondary" size="sm" :loading="settingsLoading" @click="retrySettingsLoad">
              重试加载
            </BaseButton>
          </div>
        </div>

        <div v-else class="space-y-4">
          <div class="grid grid-cols-1 gap-3 xl:grid-cols-3">
            <section class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
              <div class="mb-3 flex items-center gap-2">
                <div class="i-carbon-sprout text-green-600 dark:text-green-400" />
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  农场基础
                </h4>
              </div>
              <div class="grid gap-3 2xl:grid-cols-2 sm:grid-cols-2 xl:grid-cols-1">
                <BaseSwitch v-model="localAutomationSettings.automation.farm" label="自动种植收获" />
                <BaseSwitch v-model="localAutomationSettings.automation.task" label="自动做任务" />
                <BaseSwitch v-model="localAutomationSettings.automation.sell" label="自动卖果实" />
                <BaseSwitch v-model="localAutomationSettings.sellGoldenFruit" label="连黄金果实一起卖" />
                <BaseSwitch v-model="localAutomationSettings.automation.farm_push" label="推送触发巡田" />
                <BaseSwitch v-model="localAutomationSettings.automation.land_upgrade" label="自动升级土地" />
                <BaseSwitch v-model="localAutomationSettings.automation.skip_own_weed_bug" label="不除自己草虫" />
              </div>
            </section>

            <section class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
              <div class="mb-3 flex items-center gap-2">
                <div class="i-fas-paw text-amber-600 dark:text-amber-400" />
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  牧场策略
                </h4>
              </div>
              <div class="grid gap-3 2xl:grid-cols-2 sm:grid-cols-2 xl:grid-cols-1">
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_auto" label="自动经营牧场" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_sell" label="自动出售牧场产物" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_buy_cubs" label="自动买幼崽（收益最大）" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_rotation" label="自动游商兑换" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_task" label="自动领牧场任务" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_steal" label="自动偷好友牧场产物" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_stroke" label="自动照顾好友动物（每日 10 次）" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_hazard" label="自动对好友使坏（每日 100 次）" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_clean" label="自动清理牧场" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_upgrade" label="自动建筑升级" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_unlock" label="自动地块解锁" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_harvest" label="自动收获" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_produce" label="自动催产" />
                <BaseSelect
                  v-model="localAutomationSettings.automation.ranch_can"
                  label="罐头策略"
                  :options="ranchCanOptions"
                />
                <div
                  v-if="localAutomationSettings.automation.ranch_can === 'smart'"
                  class="col-span-full flex flex-wrap gap-4 rounded bg-amber-50 p-3 text-sm dark:bg-amber-900/20"
                >
                  <BaseInput
                    v-model.number="localAutomationSettings.automation.ranch_can_smart_seconds"
                    label="快成熟判定秒数"
                    type="number"
                    min="30"
                    max="3600"
                    class="w-40"
                  />
                  <span class="flex items-end pb-2 text-xs text-gray-500 dark:text-gray-400">
                    距成熟时间 ≤ 此秒数时喂有机罐头（默认300秒=5分钟）；普通罐头每只动物限一次，自动喂给没用过的。
                  </span>
                </div>
                <!-- 罐头自动购买(与化肥自动购买同构): 桶余量低于阈值 → 商城买 -->
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_can_buy_organic" label="自动购买有机罐头" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_can_buy_normal" label="自动购买普通罐头" />
                <div
                  v-if="localAutomationSettings.automation.ranch_can_buy_organic || localAutomationSettings.automation.ranch_can_buy_normal"
                  class="col-span-full rounded bg-green-50 p-3 text-sm space-y-3 dark:bg-green-900/20"
                >
                  <p class="text-xs text-green-700/80 dark:text-green-400/80">
                    罐头桶(普通 7003 / 有机 7004)剩余时长低于阈值时，自动去牧场商城购买对应罐头并灌进桶。按设定的检测间隔定时检测，保存设置后会立即检测一次。同时开启两种罐头购买时，优先购买有机罐头。
                  </p>
                  <div v-if="localAutomationSettings.automation.ranch_can_buy_organic" class="space-y-2">
                    <div class="text-green-700 font-medium dark:text-green-400">
                      有机罐头设置
                    </div>
                    <div class="flex flex-wrap gap-4">
                      <BaseInput
                        v-model.number="localAutomationSettings.automation.ranch_can_buy_organic_count"
                        label="购买数量"
                        type="number"
                        min="1"
                        max="99"
                      />
                      <BaseInput
                        v-model.number="localAutomationSettings.automation.ranch_can_buy_organic_threshold_hours"
                        label="触发阈值 (小时)"
                        type="number"
                        min="1"
                        max="990"
                      />
                    </div>
                  </div>
                  <div v-if="localAutomationSettings.automation.ranch_can_buy_normal" class="space-y-2">
                    <div class="text-green-700 font-medium dark:text-green-400">
                      普通罐头设置
                    </div>
                    <div class="flex flex-wrap gap-4">
                      <BaseInput
                        v-model.number="localAutomationSettings.automation.ranch_can_buy_normal_count"
                        label="购买数量"
                        type="number"
                        min="1"
                        max="99"
                      />
                      <BaseInput
                        v-model.number="localAutomationSettings.automation.ranch_can_buy_normal_threshold_hours"
                        label="触发阈值 (小时)"
                        type="number"
                        min="1"
                        max="990"
                      />
                    </div>
                  </div>
                  <div class="flex flex-wrap gap-4">
                    <BaseInput
                      v-model.number="localAutomationSettings.automation.ranch_can_buy_check_interval_minutes"
                      label="检测间隔 (分钟)"
                      type="number"
                      min="1"
                      max="1440"
                    />
                  </div>
                </div>
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_feedmachine" label="自动牧草机补草" />
                <BaseSwitch v-model="localAutomationSettings.automation.ranch_buy_grass" label="牧草断了自动购买" />
                <div class="col-span-full text-xs text-gray-400 dark:text-gray-500">
                  自动经营按 5~8 分钟一轮依次执行：收获 → 催产 → 喂罐头（按罐头策略）→ 牧草机补草 → 卖产物 → 买幼崽 → 清理牧场 → 偷好友产物 → 建筑升级 → 地块解锁 → 游商兑换 → 领牧场任务。
                  每一步都有独立开关（手动在牧场页点单个操作不受这些开关影响）；关闭总开关后所有牧场动作停止。
                  牧场任务与农场任务相互独立（服务端按场景区分）。
                </div>
              </div>
            </section>

            <section class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
              <div class="mb-3 flex items-center gap-2">
                <div class="i-carbon-shopping-cart text-amber-600 dark:text-amber-400" />
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  物资与好友
                </h4>
              </div>
              <div class="grid gap-3 2xl:grid-cols-2 sm:grid-cols-2 xl:grid-cols-1">
                <BaseSwitch v-model="localAutomationSettings.automation.fertilizer_gift" label="自动填充化肥" />
                <BaseSwitch v-model="localAutomationSettings.automation.auto_use_items" label="自动使用背包道具" />
                <span class="col-span-full text-xs text-gray-400 dark:text-gray-500">宝箱、各类礼包等可直接使用的道具会自动用掉；化肥/罐头容器、种子解锁卡、狗粮、活动道具、红包与兑换券不会自动用。</span>
                <BaseSwitch v-model="localAutomationSettings.automation.fertilizer_buy_organic" label="自动购买有机化肥" />
                <BaseSwitch v-model="localAutomationSettings.automation.fertilizer_buy_normal" label="自动购买无机化肥" />
                <BaseSwitch v-model="localAutomationSettings.automation.mystery_shop" label="自动购买神秘商店" />
                <BaseSwitch v-model="localAutomationSettings.automation.friend" label="自动好友互动" />
              </div>
            </section>

            <!-- 活动任务: 排在农场/牧场/物资后面, 让同类卡片相邻 -->
            <section class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
              <div class="mb-3 flex items-center gap-2">
                <div class="i-carbon-calendar text-rose-600 dark:text-rose-400" />
                <h4 class="text-sm text-gray-900 font-semibold dark:text-gray-100">
                  活动任务
                </h4>
              </div>
              <div class="grid gap-3 2xl:grid-cols-2 sm:grid-cols-2 xl:grid-cols-1">
                <BaseSwitch v-model="localAutomationSettings.automation.star_light_up" :label="autoLabel('star_light_up', '千星游记')" :disabled="isAutomationGated('star_light_up')" />
                <BaseSwitch v-model="localAutomationSettings.automation.solar_terms" label="节令小礼" />
                <BaseSwitch v-model="localAutomationSettings.automation.weather_task" :label="autoLabel('weather_task', '雨落成诗采集')" :disabled="isAutomationGated('weather_task')" />
                <BaseSwitch v-model="localAutomationSettings.automation.weather_research" :label="autoLabel('weather_research', '雨落成诗研究')" :disabled="isAutomationGated('weather_research')" />
                <BaseSwitch v-model="localAutomationSettings.automation.charity_task" :label="autoLabel('charity_task', '公益小红花')" :disabled="isAutomationGated('charity_task')" />
                <BaseSwitch v-model="localAutomationSettings.automation.mengchong_task" :label="autoLabel('mengchong_task', '萌宠游记任务')" :disabled="isAutomationGated('mengchong_task')" />
                <BaseSwitch v-model="localAutomationSettings.automation.mengchong_hunt" :label="autoLabel('mengchong_hunt', '萌宠游记寻宝')" :disabled="isAutomationGated('mengchong_hunt')" />
                <BaseSwitch
                  v-model="localAutomationSettings.milkTeaEnabled"
                  :label="isMilkTeaActivityGated ? '奶茶热销中（活动已在后台关闭）' : '奶茶热销中'"
                  :disabled="isMilkTeaActivityGated"
                />
                <BaseSwitch
                  v-model="localAutomationSettings.mapleEnabled"
                  :label="isMapleActivityGated ? '以薯换福（活动已在后台关闭）' : '以薯换福'"
                  :disabled="isMapleActivityGated"
                />
              </div>
            </section>
          </div>

          <!-- 需要参数/手动触发的功能: 统一卡片 -->
          <div class="space-y-3">
            <!-- 夺宝(抢宝) -->
            <!-- 已按需求隐藏(2026-10-15): 连同其子模块一起不显示; 恢复时删掉 v-if="false" -->
            <AutoTaskCard
              v-if="false"
              title="夺宝（抢宝）"
              desc="遍历好友，抢夺正在运送的宝藏"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.automation.rob_treasure" label="启用" />
              </template>
              <template #params>
                <BaseInput
                  v-model.number="localAutomationSettings.robTreasureIntervalMinutes"
                  label="检查间隔 (分钟)"
                  type="number"
                  min="1"
                  max="1440"
                  class="w-32"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.robMaxPerRun"
                  label="每轮最多抢 (个)"
                  type="number"
                  min="1"
                  max="20"
                  class="w-32"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.robDailyLimit"
                  label="每日上限 (次, 0=不限)"
                  type="number"
                  min="0"
                  max="200"
                  class="w-36"
                />
                <BaseButton variant="secondary" size="sm" :loading="treasureRunning" @click="runTreasureNow">
                  立即执行一次
                </BaseButton>
              </template>
              <!-- 子任务: 每日购买挑战书 -->
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.buyBookEnabled" label="每日购买中级挑战书" />
                <BaseInput
                  v-model.number="localAutomationSettings.buyBookCount"
                  label="每日数量 (个)"
                  type="number"
                  min="0"
                  max="20"
                  class="w-28"
                />
                <BaseButton variant="secondary" size="sm" :loading="buyBookRunning" @click="buyBooksNow">
                  立即购买一次
                </BaseButton>
                <span v-if="buyBookResult" class="text-xs text-gray-600 dark:text-gray-300">{{ buyBookResult }}</span>
              </div>
              <!-- 子任务: 限时藏品礼包(按服务端限购买满 + 买完开包) -->
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.limitedPackEnabled" label="自动买限时藏品礼包" />
                <BaseButton variant="secondary" size="sm" :loading="limitedPackRunning" @click="buyLimitedPacksNow">
                  立即买到上限
                </BaseButton>
                <span v-if="limitedPackResult" class="text-xs text-gray-600 dark:text-gray-300">{{ limitedPackResult }}</span>
              </div>
              <!-- 子任务: 典藏室(展示 + 升星 + 领评分奖励) -->
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.collectionEnabled" label="典藏室自动处理" />
                <span class="text-xs text-gray-500 dark:text-gray-400">
                  自动展示、有同名精灵时升星、领评分奖励（在「典藏室」页可看详情）
                </span>
              </div>
              <template #note>
                每次抢夺消耗 1 张挑战书（胜负都算），按对方可博弈资金挑书面值；150 金豆豆/个，游戏每日限购 2 个。
                手动夺宝在「萌宠游记 → 夺宝（抢宝）」。
              </template>
            </AutoTaskCard>

            <!-- 秋祈良愿 -->
            <!-- 已按需求隐藏(2026-10-15): 连同其子模块一起不显示; 恢复时删掉 v-if="false" -->
            <AutoTaskCard
              v-if="false"
              title="秋祈良愿（9/24 – 10/7）"
              desc="每日祈愿领好运奖励（限定种子 / 烟花桶 / 盆栽装扮），可存 5 天，漏领会邮件补发"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.autumnWishEnabled" label="每日自动祈愿" />
              </template>
              <template #actions>
                <BaseButton variant="secondary" size="sm" :loading="autumnBusy === 'claim'" @click="autumnAction('claim')">
                  立即祈愿一次
                </BaseButton>
                <span v-if="autumnResult" class="text-xs text-gray-600 dark:text-gray-300">{{ autumnResult }}</span>
              </template>
              <!-- 子任务: 放烟花 -->
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.fireworkEnabled" label="自动放烟花（每个 +30 经验）" />
                <BaseInput
                  v-model.number="localAutomationSettings.fireworkCount"
                  label="每日几个"
                  type="number"
                  min="0"
                  max="20"
                  class="w-24"
                />
                <select
                  v-model="localAutomationSettings.fireworkMode"
                  class="border border-gray-300 rounded bg-white px-2 py-1 text-xs dark:border-gray-600 dark:bg-gray-800"
                >
                  <option value="self">
                    在自己家放
                  </option>
                  <option value="friend">
                    去好友家放
                  </option>
                </select>
                <BaseButton variant="secondary" size="sm" :loading="autumnBusy === 'firework'" @click="autumnAction('firework')">
                  放一个试试
                </BaseButton>
              </div>
              <template #note>
                烟花桶来自祈愿奖励，放完会给好友推送社交事件；商城另有「烟花·花好月圆」6 钻石/个。
              </template>
            </AutoTaskCard>

            <!-- 快乐不独享 -->
            <AutoTaskCard
              title="快乐不独享 S4（10/15 起，11/04 已加档）"
              desc="每日领快乐值 +5，攒够门槛自动领档位奖励（含奶茶券惊喜礼包，背包里自动开启）"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.happyShareEnabled" label="启用" />
              </template>
              <template #actions>
                <BaseButton variant="secondary" size="sm" :loading="happyBusy" @click="happyAction">
                  立即领取一次
                </BaseButton>
                <span v-if="happyResult" class="text-xs text-gray-600 dark:text-gray-300">{{ happyResult }}</span>
              </template>
              <template #note>
                8 档：10 化肥4h · 20 有机化肥8h · 30 宣传喇叭×5 · 60 人气装饰 · 80/110/130/150 奶茶券惊喜礼包（礼包会在背包里自动开启）
              </template>
            </AutoTaskCard>

            <!-- 奶茶热销中: 这里只放开关; 操作按钮/参数在左侧栏「奶茶热销中」页面 -->
            <AutoTaskCard
              v-if="localAutomationSettings.milkTeaEnabled"
              title="奶茶热销中（10/15 – 11/16）"
              desc="自动领收银台收益（满载会暂停营业且不补发）+ 自动制作奶茶（全部果实）+ 自动互动（被雇佣后）"
            >
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.milkTeaCashier" label="自动领收银台收益（核心）" />
                <BaseSwitch v-model="localAutomationSettings.milkTeaCraft" label="自动制作奶茶（全部果实）" />
                <BaseSwitch v-model="localAutomationSettings.milkTeaAutoInteract" label="自动互动（被雇佣后）" />
                <BaseSwitch v-model="localAutomationSettings.milkTeaAutoWage" label="自动领兼职工资（被雇佣后）" />
                <BaseSwitch v-model="localAutomationSettings.milkTeaAutoBuySeed" label="自动购买森野系列种子（已解锁且等级达标）" />
                <BaseInput
                  v-if="localAutomationSettings.milkTeaAutoBuySeed"
                  v-model.number="localAutomationSettings.milkTeaSeedBuyCount"
                  label="每种购买份数"
                  type="number"
                  min="1"
                  max="9999"
                  class="w-full sm:w-52"
                />
                <BaseSwitch v-model="localAutomationSettings.milkTeaAutoUpgrade" label="自动升级店铺（营业额达标即升）" />
                <BaseSelect
                  v-model="localAutomationSettings.milkTeaHireDuration"
                  label="雇佣班次"
                  :options="MILK_TEA_HIRE_DURATION_OPTIONS"
                  class="w-full sm:w-52"
                />
              </div>
              <template #note>
                购买份数：永久限购累计达到该数量；日限购每天购买该数量。手动操作（领收益 / 制作奶茶 / 领工资 / 互动一次）和参数（店名、互动事项）都在左侧栏「奶茶热销中」页面。
              </template>
            </AutoTaskCard>

            <!-- 以薯换福: 这里只放开关; 操作按钮在左侧栏「以薯换福」页面 -->
            <AutoTaskCard
              v-if="localAutomationSettings.mapleEnabled"
              title="以薯换福（11/25 – 12/09）"
              desc="自动领红薯种子（每天一次，种子进背包后走种植流程）+ 自动卖蜜薯：多账号比价，卖给出价最高的那个摊（24:00 服务端按基础价强制清仓，所以有货就卖，不会压着不卖）"
            >
              <div class="flex flex-wrap items-center gap-3 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <BaseSwitch v-model="localAutomationSettings.mapleSell" label="自动卖蜜薯（全部卖出）" />
                <BaseSwitch v-model="localAutomationSettings.mapleAutoExchange" label="自动兑换（按左侧活动页配置）" />
              </div>
              <div v-if="localAutomationSettings.mapleSell" class="mt-2 flex flex-wrap items-center gap-2 border border-gray-200 rounded px-2.5 py-2 dark:border-gray-700">
                <span class="text-xs text-gray-500 dark:text-gray-400">期望档位（2026-12-08 起：始终卖给自己所有号里出价最高的那家；档位只用于日志标注，不再拦着不卖）:</span>
                <select
                  v-model.number="localAutomationSettings.mapleSellMinTier"
                  class="border border-gray-300 rounded bg-white px-2 py-1 text-xs dark:border-gray-600 dark:bg-gray-800"
                >
                  <option :value="0">不限（标注用）</option>
                  <option :value="2">想卖高价（有超高价时卖超高价）</option>
                  <option :value="3">想卖超高价（降档时日志提醒）</option>
                </select>
              </div>
              <template #note>
                手动领种子 / 卖薯 / 兑换都在左侧栏「以薯换福」页面。摊位卖出价由服务端结算（基础价 + 持有溢价），自己摊位卖出不限量。
              </template>
            </AutoTaskCard>

            <!-- 牧歌初启: 这里只放开关; 查看进度/手动领取在左侧栏「牧歌初启」页面 -->
            <AutoTaskCard
              v-if="localAutomationSettings.mugeEnabled"
              title="牧歌初启（11/17 – 11/30）"
              desc="自动领档位 / 助力 / 任务 / 分享奖励（每 20 分钟自查一次，进度达标即领）；另有活动时间窗闸门，活动结束后自动停"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.mugeEnabled" label="启用" />
              </template>
              <template #note>
                进度与手动「一键领取」在左侧栏「牧歌初启」页面。
              </template>
            </AutoTaskCard>

            <!-- 看广告礼包 -->
            <!-- 已按需求隐藏(2026-10-15): 连同其子模块一起不显示; 恢复时删掉 v-if="false" -->
            <AutoTaskCard
              v-if="false"
              title="看广告礼包（每日 1 次）"
              desc="礼包内容：化肥(1小时)×5。直接走完广告流程领取，不需要真的看广告"
            >
              <template #switch>
                <BaseSwitch
                  v-model="localAutomationSettings.adGiftEnabled"
                  label="启用"
                  :disabled="isQQAccount"
                />
              </template>
              <template #actions>
                <BaseButton variant="secondary" size="sm" :loading="adGiftBusy" :disabled="isQQAccount" @click="adGiftAction">
                  {{ adGiftBusy ? '领取中（约 35 秒）…' : '立即领取一次' }}
                </BaseButton>
                <span v-if="adGiftResult" class="text-xs text-gray-600 dark:text-gray-300">{{ adGiftResult }}</span>
              </template>
              <template #note>
                次数以商城接口为准，领过就不再请求。<template v-if="isQQAccount">
                  ⚠ 当前是 QQ 端 —— QQ 小程序没有广告能力，本功能会自动跳过。
                </template>
              </template>
            </AutoTaskCard>

            <!-- 口令码(2026-12-04 抓包 giftcode.GiftCodeService.RedeemGiftCode) -->
            <AutoTaskCard
              title="口令码（每个码只兑一次）"
              desc="内置当前活动口令码 + 你自己加的码。兑成功/已兑过/无效的码都会落盘，之后不再发请求；奖励进游戏邮件，由邮件自动领取。"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.giftCodeEnabled" label="启用" />
              </template>
              <div>
                <div class="mb-1 text-xs text-gray-500 dark:text-gray-400">
                  自己加的口令码（一行一个，最多 50 个；改完记得点页面下方「保存设置」）
                </div>
                <textarea
                  v-model="giftCodesText"
                  rows="3"
                  spellcheck="false"
                  placeholder="一行一个口令码"
                  class="w-full border border-gray-300 rounded bg-white px-2 py-1.5 text-xs font-mono dark:border-gray-600 dark:bg-gray-800"
                />
              </div>
              <template #actions>
                <BaseButton variant="secondary" size="sm" :loading="giftCodeBusy" @click="giftCodeAction">
                  {{ giftCodeBusy ? '兑换中…' : '立即兑换一次' }}
                </BaseButton>
                <BaseButton variant="ghost" size="sm" @click="giftCodeStatusAction()">
                  刷新状态
                </BaseButton>
                <span v-if="giftCodeResult" class="text-xs text-gray-600 dark:text-gray-300">{{ giftCodeResult }}</span>
              </template>
              <template #note>
                <div v-if="giftCodeStatus?.codes?.length" class="space-y-0.5">
                  <div v-for="c in giftCodeStatus.codes" :key="c.code" class="flex items-center gap-2">
                    <span
                      class="inline-block px-1 rounded text-[10px]"
                      :class="c.status === 'ok' ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                        : c.status === 'pending' ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                          : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'"
                    >{{ giftCodeStatusLabel(c) }}</span>
                    <span class="font-mono">{{ c.code }}</span>
                    <span v-if="c.source === 'custom'" class="text-gray-400">(自加)</span>
                  </div>
                </div>
                <div v-else>
                  点「刷新状态」查看每个码的结果（需账号在线）。每个码每个账号只能兑一次，重复兑服务端会回「该账号兑换次数已达上限」。
                </div>
              </template>
            </AutoTaskCard>

            <!-- 稀有商店(2026-12-04 抓包 shoppb.ShopService.RefreshShopInfo / RefreshShopBuy, shop_type=8) -->
            <AutoTaskCard
              title="稀有商店（每周一 00:00 刷新）"
              desc="自动买稀有种子，只买金币位（钻石商品、钻石刷新一律不碰）。买完用「看广告」刷新一次再买一轮。12-04 实测：服务端认的是「真看完广告」——提前上报虽然会回成功，但商店不换货、次数还照扣，所以现在等满 34 秒再报，只有轮次真的变了才记下这个时长复用。"
            >
              <template #switch>
                <BaseSwitch v-model="localAutomationSettings.refreshShopEnabled" label="启用" />
              </template>
              <div class="flex flex-wrap items-center gap-3">
                <BaseSwitch v-model="localAutomationSettings.refreshShopAdRefresh" label="看广告刷新（每周 1 次）" />
                <BaseInput
                  v-model.number="localAutomationSettings.refreshShopMaxGoldPerSlot"
                  label="单格总价上限（金币，0=不限）"
                  type="number"
                  min="0"
                  step="10000"
                  class="w-32"
                />
              </div>
              <template #actions>
                <BaseButton variant="secondary" size="sm" :loading="refreshShopBusy" @click="refreshShopAction">
                  {{ refreshShopBusy ? '买+刷新中（可能要等 30 秒）…' : '立即买一轮' }}
                </BaseButton>
                <BaseButton variant="ghost" size="sm" @click="refreshShopStatusAction()">
                  刷新状态
                </BaseButton>
                <span v-if="refreshShopResult" class="text-xs text-gray-600 dark:text-gray-300">{{ refreshShopResult }}</span>
              </template>
              <template #note>
                <div v-if="refreshShopStatus?.shop?.goods?.length" class="space-y-0.5">
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    第 {{ refreshShopStatus.shop.round }} 轮 · 下次重置 {{ formatResetTime(refreshShopStatus.state?.nextResetAt) }}
                    <span v-if="refreshShopStatus.state?.adWaitMs"> · 刷新实测等待 {{ (refreshShopStatus.state.adWaitMs / 1000).toFixed(1) }}s</span>
                  </div>
                  <div v-for="g in refreshShopStatus.shop.goods" :key="g.slot" class="flex items-center gap-2">
                    <span class="inline-block px-1 rounded text-[10px] bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">格{{ g.slot }}</span>
                    <span>{{ refreshShopSlotLabel(g) }}</span>
                  </div>
                </div>
                <div v-else>
                  每周一 00:00 刷新，一周 = 首轮 + 看广告刷新 1 次。钻石商品和 30 钻刷新都不碰。点「刷新状态」看最近一次查到的 4 格商品。
                </div>
              </template>
            </AutoTaskCard>
          </div>

          <!-- 防封号(低调)模式 -->
          <div class="border border-amber-200 rounded bg-amber-50 p-3 space-y-3 dark:border-amber-900/40 dark:bg-amber-900/10">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div class="text-sm text-amber-800 font-medium dark:text-amber-300">
                  防封号（低调模式）
                </div>
                <div class="mt-0.5 text-xs text-gray-600 dark:text-gray-400">
                  不长期在线：在线一小段时间 → 离线一大段时间循环；作物成熟时自动提前上线收取。
                </div>
                <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  与「自动取码」配合：取码只更新 Code，不会打断正在进行的在线会话；离线期间也不会被取码自动拉起。
                </div>
              </div>
              <BaseSwitch v-model="localAutomationSettings.stealthEnabled" label="启用" />
            </div>

            <div v-if="localAutomationSettings.stealthEnabled" class="space-y-2">
              <div class="flex flex-wrap items-end gap-3">
                <BaseInput
                  v-model.number="localAutomationSettings.stealthOnlineMinMinutes"
                  label="单次在线最短 (分钟)"
                  type="number"
                  min="1"
                  max="180"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.stealthOnlineMaxMinutes"
                  label="单次在线最长 (分钟)"
                  type="number"
                  min="1"
                  max="180"
                />
              </div>
              <div class="flex flex-wrap items-end gap-3">
                <BaseInput
                  v-model.number="localAutomationSettings.stealthOfflineMinMinutes"
                  label="离线最短 (分钟)"
                  type="number"
                  min="1"
                  max="1440"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.stealthOfflineMaxMinutes"
                  label="离线最长 (分钟)"
                  type="number"
                  min="1"
                  max="1440"
                />
              </div>
              <BaseSwitch v-model="localAutomationSettings.stealthWakeForRipe" label="作物成熟时优先上线收取（推荐）" />

              <!-- 实时状态 -->
              <div class="rounded bg-white p-2 text-xs dark:bg-gray-800">
                <div class="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <span class="shrink-0 text-gray-500 dark:text-gray-400">当前账号状态</span>
                  <span v-if="stealthSaveState === 'saving'" class="min-w-0 text-blue-500">正在保存…</span>
                  <span v-else-if="stealthSaveState === 'error'" class="min-w-0 break-words text-red-500">保存失败：{{ stealthSaveError }}</span>
                  <span v-else-if="stealthDirty" class="min-w-0 text-amber-600 dark:text-amber-400">有未保存的修改…</span>
                  <span v-else-if="stealthSaveState === 'saved'" class="min-w-0 text-gray-400">已自动保存 {{ stealthSavedAt }}</span>
                  <span v-else class="min-w-0 text-gray-400">修改后自动保存</span>
                </div>
                <div v-if="stealthStatusError" class="mb-2 rounded bg-red-50 px-2 py-1 text-red-600 dark:bg-red-900/30 dark:text-red-300">
                  {{ stealthStatusError }}
                </div>
                <div v-if="myStealth" class="space-y-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span
                      class="rounded px-1.5 py-0.5"
                      :class="myStealth.phase === 'online'
                        ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                        : myStealth.phase === 'offline'
                          ? 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                          : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'"
                    >
                      {{ !myStealth.enabled
                        ? '未启用'
                        : myStealth.phase === 'online'
                          ? '在线中'
                          : myStealth.phase === 'offline'
                            ? '离线中'
                            : '待调度' }}
                    </span>
                    <span v-if="myStealth.nextSwitchAt" class="text-gray-600 dark:text-gray-300">
                      {{ myStealth.phase === 'online' ? '预计' : '预计' }}
                      {{ fmtClock(myStealth.nextSwitchAt) }} {{ myStealth.phase === 'online' ? '下线' : '上线' }}
                      ({{ fmtRemain(myStealth.nextSwitchInSec) }}后)
                    </span>
                  </div>
                  <div v-if="myStealth.lastReason" class="text-gray-500 dark:text-gray-400">
                    {{ myStealth.lastReason }}
                  </div>
                  <div v-if="myStealth.ripeness && myStealth.ripeness.nextReadyAt" class="text-gray-400 dark:text-gray-500">
                    下一批成熟: {{ fmtClock(myStealth.ripeness.nextReadyAt * 1000) }}
                    <span v-if="myStealth.ripeness.ripeCount > 0">(当前有 {{ myStealth.ripeness.ripeCount }} 块地已成熟)</span>
                  </div>
                </div>
                <div v-else class="text-gray-400 dark:text-gray-500">
                  暂无状态记录（开启防封号后自动开始计时）
                </div>
                <div class="mt-2 flex gap-2 border-t border-gray-100 pt-2 dark:border-gray-700">
                  <BaseButton variant="secondary" size="sm" :loading="stealthLoading" @click="handleForceStealth('offline')">
                    立即下线
                  </BaseButton>
                  <BaseButton variant="secondary" size="sm" :loading="stealthLoading" @click="handleForceStealth('online')">
                    立即上线
                  </BaseButton>
                </div>
              </div>
            </div>
          </div>

          <div v-if="localAutomationSettings.automation.fertilizer_buy_organic || localAutomationSettings.automation.fertilizer_buy_normal" class="rounded bg-green-50 p-3 text-sm space-y-3 dark:bg-green-900/20">
            <div v-if="localAutomationSettings.automation.fertilizer_buy_organic" class="space-y-2">
              <div class="text-green-700 font-medium dark:text-green-400">
                有机化肥设置
              </div>
              <div class="flex flex-wrap gap-4">
                <BaseInput
                  v-model.number="localAutomationSettings.fertilizerBuyOrganicCount"
                  label="购买数量"
                  type="number"
                  min="1"
                  max="10000"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.fertilizerBuyOrganicThresholdHours"
                  label="触发阈值 (小时)"
                  type="number"
                  min="1"
                  max="990"
                />
              </div>
            </div>
            <div v-if="localAutomationSettings.automation.fertilizer_buy_normal" class="space-y-2">
              <div class="text-green-700 font-medium dark:text-green-400">
                无机化肥设置
              </div>
              <div class="flex flex-wrap gap-4">
                <BaseInput
                  v-model.number="localAutomationSettings.fertilizerBuyNormalCount"
                  label="购买数量"
                  type="number"
                  min="1"
                  max="10000"
                />
                <BaseInput
                  v-model.number="localAutomationSettings.fertilizerBuyNormalThresholdHours"
                  label="触发阈值 (小时)"
                  type="number"
                  min="1"
                  max="990"
                />
              </div>
            </div>
            <div class="flex flex-wrap gap-4">
              <BaseInput
                v-model.number="localAutomationSettings.fertilizerBuyCheckIntervalMinutes"
                label="检测间隔 (分钟)"
                type="number"
                min="1"
                max="1440"
              />
            </div>
            <p class="text-xs text-gray-500 dark:text-gray-400">
              系统会按照设定的检测间隔定时检测化肥容器剩余量，当低于触发阈值时自动购买。保存设置后会立即检测一次。同时开启两种化肥购买时，优先购买有机化肥。
            </p>
          </div>

          <div v-if="localAutomationSettings.automation.friend" class="flex flex-wrap gap-4 rounded bg-blue-50 p-3 text-sm dark:bg-blue-900/20">
            <BaseSwitch v-model="localAutomationSettings.automation.friend_steal" label="自动偷菜" />
            <BaseSwitch v-model="localAutomationSettings.automation.friend_help" label="自动帮忙" />
            <BaseSwitch v-model="localAutomationSettings.automation.friend_bad" label="自动捣乱" />
            <BaseSwitch v-model="localAutomationSettings.automation.friend_help_exp_limit" label="经验满不帮忙" />
          </div>

          <div class="space-y-3">
            <div class="border border-amber-200 rounded bg-amber-50/60 p-3 dark:border-amber-800/60 dark:bg-amber-900/10">
              <div class="mb-2 text-sm text-amber-800 font-medium dark:text-amber-300">
                施肥范围
              </div>
              <div class="grid grid-cols-2 gap-2 md:grid-cols-4">
                <label
                  v-for="option in fertilizerLandTypeOptions"
                  :key="option.value"
                  class="flex cursor-pointer items-center gap-1.5 rounded bg-white px-2 py-1 text-xs text-gray-700 dark:bg-gray-800 dark:text-gray-300"
                >
                  <input
                    v-model="localAutomationSettings.automation.fertilizer_land_types"
                    :value="option.value"
                    type="checkbox"
                    class="h-3.5 w-3.5"
                  >
                  <span>{{ option.label }}</span>
                </label>
              </div>
              <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                施肥前会优先按土地类型过滤，仅对命中范围的地块执行施肥策略。
              </p>
            </div>

            <BaseSelect
              v-model="localAutomationSettings.automation.fertilizer"
              label="施肥策略"
              :options="fertilizerOptions"
            />

            <div class="flex items-center gap-4">
              <BaseSwitch
                v-model="localAutomationSettings.automation.fertilizer_multi_season"
                label="多季补肥"
              />
            </div>

            <div v-if="localAutomationSettings.automation.fertilizer === 'smart'" class="flex flex-wrap gap-4 rounded bg-amber-50 p-3 text-sm dark:bg-amber-900/20">
              <BaseInput
                v-model.number="localAutomationSettings.automation.fertilizer_smart_seconds"
                label="快成熟判定秒数"
                type="number"
                min="30"
                max="3600"
                class="w-40"
              />
              <span class="flex items-end pb-2 text-xs text-gray-500 dark:text-gray-400">
                距离成熟时间 ≤ 此秒数时施有机肥（默认300秒=5分钟）
              </span>
            </div>
          </div>

          <div class="flex justify-end gap-2 border-t pt-3 dark:border-gray-700">
            <BaseButton
              variant="primary"
              size="sm"
              :loading="automationSaving"
              @click="saveAutomationSettings"
            >
              保存自动控制
            </BaseButton>
          </div>
        </div>
      </div>

      <!-- 用户与通知 -->
      <div v-else-if="activeTab === 'user'" class="space-y-4">
        <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
          用户与通知
        </h3>

        <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
          <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
            <div class="i-carbon-password" />
            修改用户密码
          </h4>

          <div class="space-y-3">
            <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
              <BaseInput
                v-model="passwordForm.old"
                label="当前密码"
                type="password"
                placeholder="当前用户密码"
              />
              <BaseInput
                v-model="passwordForm.new"
                label="新密码"
                type="password"
                placeholder="至少 4 位"
              />
              <BaseInput
                v-model="passwordForm.confirm"
                label="确认新密码"
                type="password"
                placeholder="再次输入新密码"
              />
            </div>

            <div class="flex items-center justify-end pt-1">
              <BaseButton
                variant="primary"
                size="sm"
                :loading="passwordSaving"
                @click="handleChangePassword"
              >
                修改用户密码
              </BaseButton>
            </div>
          </div>
        </div>

        <div v-if="settingsLoadError" class="border border-red-200 rounded-lg bg-red-50 p-4 text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="text-sm font-semibold">
                用户与通知设置加载失败
              </div>
              <div class="mt-1 break-words text-xs">
                {{ settingsLoadError }}
              </div>
              <div class="mt-1 text-xs opacity-80">
                为避免覆盖服务端数据，加载成功前不可保存或测试通知。
              </div>
            </div>
            <BaseButton variant="secondary" size="sm" :loading="settingsLoading" @click="retrySettingsLoad">
              重试加载
            </BaseButton>
          </div>
        </div>

        <div v-else-if="!currentAccountId" class="py-8 text-center text-gray-500">
          <div class="i-carbon-settings-adjust mx-auto mb-2 text-3xl text-gray-400" />
          <p>请先选择账号</p>
        </div>

        <div v-else class="space-y-4">
          <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
            <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
              <div class="i-carbon-notification" />
              下线提醒
            </h4>

            <div class="space-y-3">
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2 sm:grid-cols-2">
                <div class="flex flex-col gap-1.5">
                  <div class="flex items-center justify-between">
                    <span class="text-sm text-gray-700 font-medium dark:text-gray-300">推送渠道</span>
                    <BaseButton
                      variant="text"
                      size="sm"
                      :disabled="!currentChannelDocUrl"
                      @click="openChannelDocs"
                    >
                      官网
                    </BaseButton>
                  </div>
                  <BaseSelect
                    v-model="localOffline.channel"
                    :options="channelOptions"
                  />
                </div>
                <BaseSelect
                  v-model="localOffline.reloginUrlMode"
                  label="重登录链接"
                  :options="reloginUrlModeOptions"
                />
              </div>

              <BaseInput
                v-model="localOffline.endpoint"
                label="接口地址"
                type="text"
                :disabled="localOffline.channel !== 'webhook'"
              />

              <BaseInput
                v-model="localOffline.token"
                label="Token"
                type="text"
                placeholder="接收端 token"
              />

              <div class="grid grid-cols-1 gap-3 md:grid-cols-2 sm:grid-cols-2">
                <BaseInput
                  v-model="localOffline.title"
                  label="标题"
                  type="text"
                  placeholder="提醒标题"
                />
                <BaseInput
                  v-model.number="localOffline.offlineDeleteSec"
                  label="离线删除账号 (秒)"
                  type="number"
                  min="0"
                  placeholder="0 表示不删除"
                />
              </div>

              <BaseInput
                v-model="localOffline.msg"
                label="内容"
                type="text"
                placeholder="提醒内容"
              />
            </div>

            <div class="mt-4 flex justify-end gap-2 border-t pt-3 dark:border-gray-700">
              <BaseButton
                variant="secondary"
                size="sm"
                :loading="offlineTesting"
                :disabled="offlineSaving"
                @click="handleTestOffline"
              >
                测试通知
              </BaseButton>
              <BaseButton
                variant="primary"
                size="sm"
                :loading="offlineSaving"
                :disabled="offlineTesting"
                @click="handleSaveOffline"
              >
                保存下线提醒设置
              </BaseButton>
            </div>
          </div>
        </div>
      </div>
    </div>

    <ConfirmModal
      :show="modalVisible"
      :title="modalConfig.title"
      :message="modalConfig.message"
      :type="modalConfig.type"
      :is-alert="modalConfig.isAlert"
      confirm-text="知道了"
      @confirm="modalVisible = false"
      @cancel="modalVisible = false"
    />
  </div>
</template>
