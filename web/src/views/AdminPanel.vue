<script setup lang="ts">
import type { Card, UserCard } from '@/stores/user'
import { computed, onMounted, ref, watch } from 'vue'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useToastStore } from '@/stores/toast'
import { useUserStore } from '@/stores/user'

const userStore = useUserStore()
const toast = useToastStore()

const activeTab = ref<'card' | 'user' | 'log' | 'system'>(
  (localStorage.getItem('admin-active-tab') as 'card' | 'user' | 'log' | 'system') || 'card',
)

watch(activeTab, (newTab) => {
  localStorage.setItem('admin-active-tab', newTab)
})

const tabs = [
  { key: 'card', label: '卡密', icon: 'i-carbon-ticket' },
  { key: 'user', label: '用户', icon: 'i-carbon-user-admin' },
  { key: 'log', label: '日志', icon: 'i-carbon-document' },
  { key: 'system', label: '系统', icon: 'i-carbon-settings' },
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

// ========== 卡密管理 ==========
const cards = ref<Card[]>([])
const cardsLoading = ref(false)
const showCreateModal = ref(false)

const newCard = ref({
  description: '',
  days: 30,
  count: 1,
  type: 'time' as 'time' | 'quota',
})

const selectedCards = ref<Set<string>>(new Set())
const selectAll = ref(false)

const searchQuery = ref('')
const filterStatus = ref<'all' | 'used' | 'unused' | 'enabled' | 'disabled'>('all')
const cardTypeFilter = ref<'all' | 'time' | 'quota'>('all')

// 卡密领取功能
const cardClaimEnabled = ref(false)
const cardClaimLoading = ref(false)

const unusedTimeCardsCount = computed(() => {
  return cards.value.filter(c => c.type === 'time' && !c.usedBy && c.enabled).length
})

const filteredCards = computed(() => {
  let result = cards.value

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    result = result.filter(card =>
      card.code.toLowerCase().includes(query)
      || card.description.toLowerCase().includes(query)
      || (card.usedBy && card.usedBy.toLowerCase().includes(query)),
    )
  }

  switch (filterStatus.value) {
    case 'used':
      result = result.filter(card => card.usedBy)
      break
    case 'unused':
      result = result.filter(card => !card.usedBy)
      break
    case 'enabled':
      result = result.filter(card => card.enabled)
      break
    case 'disabled':
      result = result.filter(card => !card.enabled)
      break
  }

  if (cardTypeFilter.value !== 'all') {
    result = result.filter(card => card.type === cardTypeFilter.value)
  }

  return result
})

async function fetchCards() {
  cardsLoading.value = true
  try {
    const result = await userStore.getAllCards()
    if (result.ok) {
      cards.value = result.data
    }
    else {
      toast.error(result.error || '获取卡密列表失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '获取卡密列表失败')
  }
  finally {
    cardsLoading.value = false
  }
}

async function fetchCardClaimStatus() {
  cardClaimLoading.value = true
  try {
    const res = await api.get('/api/card-claim/status')
    if (res.data.ok) {
      cardClaimEnabled.value = res.data.enabled
    }
  }
  catch (e: any) {
    console.error('获取卡密领取状态失败:', e)
  }
  finally {
    cardClaimLoading.value = false
  }
}

async function toggleCardClaimStatus(enabled: boolean | undefined) {
  if (enabled === undefined)
    return
  cardClaimLoading.value = true
  try {
    const res = await api.post('/api/admin/card-claim/status', { enabled })
    if (res.data.ok) {
      cardClaimEnabled.value = res.data.enabled
      toast.success(enabled ? '卡密领取功能已开启' : '卡密领取功能已关闭')
    }
  }
  catch (e: any) {
    toast.error(e.message || '操作失败')
    cardClaimEnabled.value = !enabled
  }
  finally {
    cardClaimLoading.value = false
  }
}

async function createCard() {
  if (!newCard.value.description) {
    toast.warning('请输入卡密描述')
    return
  }

  const count = Math.min(Math.max(Number.parseInt(String(newCard.value.count), 10) || 1, 1), 100)

  try {
    const result = await userStore.createCard(
      newCard.value.description,
      newCard.value.days,
      count > 1 ? count : undefined,
      newCard.value.type,
    )
    if (result.ok) {
      if (result.batch) {
        toast.success(`成功创建 ${result.count} 个卡密`)
        exportCardsToFile(result.data, `卡密批量导出_${newCard.value.description}_${formatDateForFile(Date.now())}.txt`)
      }
      else {
        toast.success('卡密创建成功')
      }
      showCreateModal.value = false
      newCard.value = { description: '', days: 30, count: 1, type: 'time' }
      await fetchCards()
    }
    else {
      toast.error(result.error || '创建卡密失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '创建卡密失败')
  }
}

async function toggleCardStatus(card: Card) {
  try {
    const result = await userStore.updateCard(card.code, { enabled: !card.enabled })
    if (result.ok) {
      toast.success(card.enabled ? '卡密已禁用' : '卡密已启用')
      await fetchCards()
    }
    else {
      toast.error(result.error || '操作失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '操作失败')
  }
}

async function deleteCard(card: Card) {
  if (!confirm(`确定要删除卡密 ${card.code} 吗？`))
    return

  try {
    const result = await userStore.deleteCard(card.code)
    if (result.ok) {
      toast.success('卡密删除成功')
      await fetchCards()
    }
    else {
      toast.error(result.error || '删除卡密失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '删除卡密失败')
  }
}

async function deleteSelectedCards() {
  const selectedCodes = Array.from(selectedCards.value)
  if (selectedCodes.length === 0) {
    toast.warning('请先选择要删除的卡密')
    return
  }

  if (!confirm(`确定要删除选中的 ${selectedCodes.length} 个卡密吗？此操作不可恢复！`))
    return

  try {
    const result = await userStore.deleteCardsBatch(selectedCodes)
    if (result.ok) {
      toast.success(`成功删除 ${result.deletedCount} 个卡密`)
      if (result.notFoundCount > 0) {
        toast.warning(`${result.notFoundCount} 个卡密未找到`)
      }
      selectedCards.value.clear()
      selectAll.value = false
      await fetchCards()
    }
    else {
      toast.error(result.error || '批量删除卡密失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '批量删除卡密失败')
  }
}

async function copyCode(code: string) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(code)
      toast.success('卡密已复制到剪贴板')
    }
    else {
      const textArea = document.createElement('textarea')
      textArea.value = code
      textArea.style.position = 'fixed'
      textArea.style.opacity = '0'
      document.body.appendChild(textArea)
      textArea.select()
      document.execCommand('copy')
      toast.success('卡密已复制到剪贴板')
      document.body.removeChild(textArea)
    }
  }
  catch (e) {
    toast.error('复制失败，请手动复制')
    console.error('复制失败:', e)
  }
}

async function copySelectedCards() {
  const codes = Array.from(selectedCards.value)
  if (codes.length === 0)
    return

  try {
    const text = codes.join('\n')
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      toast.success(`已复制 ${codes.length} 个卡密到剪贴板`)
    }
    else {
      const textArea = document.createElement('textarea')
      textArea.value = text
      textArea.style.position = 'fixed'
      textArea.style.opacity = '0'
      document.body.appendChild(textArea)
      textArea.select()
      document.execCommand('copy')
      toast.success(`已复制 ${codes.length} 个卡密到剪贴板`)
      document.body.removeChild(textArea)
    }
  }
  catch (e) {
    toast.error('复制失败，请手动复制')
    console.error('复制失败:', e)
  }
}

function formatDate(timestamp: number | null) {
  if (!timestamp)
    return '-'
  return new Date(timestamp).toLocaleString('zh-CN')
}

function formatDateForFile(timestamp: number) {
  const date = new Date(timestamp)
  return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}_${String(date.getHours()).padStart(2, '0')}${String(date.getMinutes()).padStart(2, '0')}`
}

function getCardTypeLabel(card: Card) {
  if (card.type === 'quota') {
    return '额度'
  }
  return '时间'
}

function getCardValueLabel(card: Card) {
  if (card.type === 'quota') {
    return `+${card.days}额度`
  }
  if (card.days === -1)
    return '永久'
  return `${card.days}天`
}

function exportCardsToFile(cardsToExport: Card[], filename?: string) {
  if (!cardsToExport || cardsToExport.length === 0) {
    toast.warning('没有可导出的卡密')
    return
  }

  const content = cardsToExport.map(card =>
    `卡密: ${card.code}\n描述: ${card.description}\n时长: ${getCardTypeLabel(card)}\n状态: ${card.enabled ? '启用' : '禁用'}\n${card.usedBy ? `使用者: ${card.usedBy}\n使用时间: ${formatDate(card.usedAt)}` : '未使用'}\n创建时间: ${formatDate(card.createdAt)}\n${'='.repeat(40)}`,
  ).join('\n\n')

  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename || `卡密导出_${formatDateForFile(Date.now())}.txt`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)

  toast.success(`已导出 ${cardsToExport.length} 个卡密到文件`)
}

function toggleSelectAll() {
  if (selectAll.value) {
    filteredCards.value.forEach(card => selectedCards.value.add(card.code))
  }
  else {
    filteredCards.value.forEach(card => selectedCards.value.delete(card.code))
  }
}

function toggleSelectCard(code: string) {
  if (selectedCards.value.has(code)) {
    selectedCards.value.delete(code)
    selectAll.value = false
  }
  else {
    selectedCards.value.add(code)
    if (filteredCards.value.every(card => selectedCards.value.has(card.code))) {
      selectAll.value = true
    }
  }
}

// ========== 用户管理 ==========
interface UserInfo {
  username: string
  role: string
  card: UserCard | null
  accountLimit: number
}

interface EditForm {
  newUsername: string
  password: string
  accountLimit: number
  expiresAt: string
  isPermanent: boolean
}

const users = ref<UserInfo[]>([])
const usersLoading = ref(false)
const showEditModal = ref(false)
const selectedUser = ref<UserInfo | null>(null)
const editForm = ref<EditForm>({
  newUsername: '',
  password: '',
  accountLimit: 2,
  expiresAt: '',
  isPermanent: false,
})
const editLoading = ref(false)

const currentUsername = computed(() => userStore.username)

async function fetchUsers() {
  usersLoading.value = true
  try {
    const result = await userStore.getAllUsers()
    if (result.ok) {
      users.value = result.data
    }
    else {
      toast.error(result.error || '获取用户列表失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '获取用户列表失败')
  }
  finally {
    usersLoading.value = false
  }
}

async function toggleUserStatus(user: UserInfo) {
  try {
    const updates: Partial<UserCard> = { enabled: !user.card?.enabled }
    const result = await userStore.updateUser(user.username, updates)
    if (result.ok) {
      toast.success(user.card?.enabled ? '用户已封禁' : '用户已解封')
      await fetchUsers()
    }
    else {
      toast.error(result.error || '操作失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '操作失败')
  }
}

async function deleteUser(user: UserInfo) {
  if (!confirm(`确定要删除用户 ${user.username} 吗？此操作不可恢复！`))
    return

  try {
    const result = await userStore.deleteUser(user.username)
    if (result.ok) {
      toast.success('用户删除成功')
      await fetchUsers()
    }
    else {
      toast.error(result.error || '删除用户失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '删除用户失败')
  }
}

function openEditModal(user: UserInfo) {
  selectedUser.value = user
  editForm.value = {
    newUsername: user.username,
    password: '',
    accountLimit: user.accountLimit || 2,
    expiresAt: user.card?.expiresAt ? formatDateTimeLocal(user.card.expiresAt) : '',
    isPermanent: user.card?.days === -1,
  }
  showEditModal.value = true
}

function formatDateTimeLocal(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${year}-${month}-${day}T${hours}:${minutes}`
}

async function handleEdit() {
  if (!selectedUser.value)
    return

  editLoading.value = true
  try {
    const expiresAtValue = editForm.value.isPermanent
      ? null
      : (editForm.value.expiresAt ? new Date(editForm.value.expiresAt).getTime() : null)

    const updateData: Record<string, any> = {
      accountLimit: editForm.value.accountLimit,
      expiresAt: expiresAtValue,
      isPermanent: editForm.value.isPermanent,
    }

    if (editForm.value.newUsername && editForm.value.newUsername !== selectedUser.value.username) {
      updateData.newUsername = editForm.value.newUsername
    }

    if (editForm.value.password) {
      updateData.password = editForm.value.password
    }

    const res = await api.post(`/api/admin/users/${selectedUser.value.username}/edit`, updateData)

    if (res.data.ok) {
      toast.success('用户信息已更新')
      showEditModal.value = false
      await fetchUsers()
    }
    else {
      toast.error(res.data.error || '更新失败')
    }
  }
  catch (e: any) {
    toast.error(e?.response?.data?.error || e?.message || '更新失败')
  }
  finally {
    editLoading.value = false
  }
}

function getDaysLabel(days: number) {
  if (days === -1)
    return '永久'
  return `${days}天`
}

function isExpired(card: UserCard | null) {
  if (!card?.expiresAt)
    return false
  return Date.now() > card.expiresAt
}

// ========== 登录日志 ==========
interface LoginLog {
  id: string
  timestamp: number
  event: 'login_success' | 'login_failed'
  username: string
  errorType: string | null
  ip: string
  userAgent: string
}

const loginLogs = ref<LoginLog[]>([])
const loginLogsLoading = ref(false)
const loginLogsTotal = ref(0)
const showClearLogsConfirm = ref(false)
const clearLogsLoading = ref(false)

async function fetchLoginLogs() {
  loginLogsLoading.value = true
  try {
    const result = await userStore.getLoginLogs(100, 0)
    if (result.ok) {
      loginLogs.value = result.data.logs
      loginLogsTotal.value = result.data.total
    }
    else {
      toast.error(result.error || '获取登录日志失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '获取登录日志失败')
  }
  finally {
    loginLogsLoading.value = false
  }
}

function openClearLogsConfirm() {
  if (loginLogsTotal.value === 0) {
    toast.warning('暂无日志可清空')
    return
  }
  showClearLogsConfirm.value = true
}

async function confirmClearLogs() {
  clearLogsLoading.value = true
  try {
    const result = await userStore.clearLoginLogs()
    if (result.ok) {
      toast.success('日志已清空')
      loginLogs.value = []
      loginLogsTotal.value = 0
      showClearLogsConfirm.value = false
    }
    else {
      toast.error(result.error || '清空失败')
    }
  }
  catch (e: any) {
    toast.error(e.message || '清空失败')
  }
  finally {
    clearLogsLoading.value = false
  }
}

function formatLogTime(timestamp: number): string {
  const date = new Date(timestamp)
  return date.toLocaleString('zh-CN')
}

function getEventLabel(event: string): string {
  return event === 'login_success' ? '登录成功' : '登录失败'
}

function getEventClass(event: string): string {
  return event === 'login_success'
    ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
    : 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
}

function getErrorTypeLabel(errorType: string | null): string {
  if (!errorType)
    return '-'
  const labels: Record<string, string> = {
    rate_limit: '速率限制',
    locked: '账户锁定',
    invalid_credentials: '凭证错误',
  }
  return labels[errorType] || errorType
}

function parseBrowser(userAgent: string): string {
  if (!userAgent || userAgent === 'unknown')
    return '未知'

  if (userAgent.includes('Edg/')) {
    const match = userAgent.match(/Edg\/([\d.]+)/)
    return `Edge ${match ? match[1] : ''}`
  }
  if (userAgent.includes('Chrome/')) {
    const match = userAgent.match(/Chrome\/([\d.]+)/)
    return `Chrome ${match ? match[1] : ''}`
  }
  if (userAgent.includes('Firefox/')) {
    const match = userAgent.match(/Firefox\/([\d.]+)/)
    return `Firefox ${match ? match[1] : ''}`
  }
  if (userAgent.includes('Safari/') && !userAgent.includes('Chrome')) {
    const match = userAgent.match(/Version\/([\d.]+)/)
    return `Safari ${match ? match[1] : ''}`
  }
  if (userAgent.includes('MSIE') || userAgent.includes('Trident/')) {
    return 'IE'
  }

  return '其他'
}

// ========== 系统配置 ==========
const systemConfigSaving = ref(false)
const systemConfigLoading = ref(false)

const localSystemConfig = ref({
  serverUrl: 'wss://gate-obt.nqf.qq.com/prod/ws',
  clientVersion: '1.14.2.15_20260922',
  platform: 'qq',
  os: 'iOS',
  activityHeFeng: true,
  activityQingNiang: true,
  activityQianXing: true,
  activityYuLuoChengShi: true,
  activityGongYiXiaoHongHua: true,
  activityMengChong: true,
  activityMilkTea: true,
  activityMaple: true,
  activityMuge: true,
})

// 运行时实际生效的值(服务端 getRuntimeConfig 返回), 与"已保存"分开显示,
// 方便一眼看出"改了但没生效"的情况
const runtimeSystemConfig = ref<any>(null)
// 服务器下发的版本跟进结论(以资源日期判断是否落后)
const versionCheck = ref<any>(null)

const defaultSystemConfig = ref({
  serverUrl: 'wss://gate-obt.nqf.qq.com/prod/ws',
  clientVersion: '1.14.2.15_20260922',
  platform: 'qq',
  os: 'iOS',
  activityHeFeng: true,
  activityQingNiang: true,
  activityQianXing: true,
  activityYuLuoChengShi: true,
  activityGongYiXiaoHongHua: true,
  activityMengChong: true,
  activityMilkTea: true,
  activityMaple: true,
  activityMuge: true,
})

const activitySaving = ref(false)

async function handleSaveActivityConfig() {
  activitySaving.value = true
  try {
    const { data } = await api.post('/api/admin/system-config', {
      activityHeFeng: localSystemConfig.value.activityHeFeng,
      activityQingNiang: localSystemConfig.value.activityQingNiang,
      activityQianXing: localSystemConfig.value.activityQianXing,
      activityYuLuoChengShi: localSystemConfig.value.activityYuLuoChengShi,
      activityGongYiXiaoHongHua: localSystemConfig.value.activityGongYiXiaoHongHua,
      activityMengChong: localSystemConfig.value.activityMengChong,
      activityMilkTea: localSystemConfig.value.activityMilkTea,
      activityMaple: localSystemConfig.value.activityMaple,
      activityMuge: localSystemConfig.value.activityMuge,
    })
    if (data?.ok) {
      showAlert('活动配置已保存，前端菜单已同步更新', 'primary')
    }
    else {
      showAlert(data?.error || '保存失败', 'danger')
    }
  }
  catch (e: any) {
    showAlert(`保存失败: ${e.message || '未知错误'}`, 'danger')
  }
  finally {
    activitySaving.value = false
  }
}

async function handleResetActivityConfig() {
  localSystemConfig.value.activityHeFeng = true
  localSystemConfig.value.activityQingNiang = true
  localSystemConfig.value.activityQianXing = true
  localSystemConfig.value.activityYuLuoChengShi = true
  localSystemConfig.value.activityGongYiXiaoHongHua = true
  localSystemConfig.value.activityMengChong = true
  localSystemConfig.value.activityMilkTea = true
  localSystemConfig.value.activityMaple = true
  localSystemConfig.value.activityMuge = true
  await handleSaveActivityConfig()
}

const platformOptions = [
  { label: 'QQ', value: 'qq' },
  { label: '微信', value: 'wx' },
]

const osOptions = [
  { label: 'iOS', value: 'iOS' },
  { label: 'Android', value: 'Android' },
]

async function loadSystemConfig() {
  systemConfigLoading.value = true
  try {
    const { data } = await api.get('/api/admin/system-config')
    if (data?.ok) {
      // 后端已把空串兜底成生效值, 这里再补一层: saved 里为空时不覆盖默认值,
      // 否则输入框会回显空白(服务器地址"不显示"就是这么来的)
      if (data.data.default) {
        defaultSystemConfig.value = { ...defaultSystemConfig.value, ...data.data.default }
      }
      if (data.data.saved) {
        const merged = { ...defaultSystemConfig.value, ...data.data.saved }
        if (!String(merged.serverUrl || '').trim())
          merged.serverUrl = data.data.default?.serverUrl || defaultSystemConfig.value.serverUrl
        if (!String(merged.clientVersion || '').trim())
          merged.clientVersion = data.data.default?.clientVersion || defaultSystemConfig.value.clientVersion
        localSystemConfig.value = merged
      }
      // 同时把运行时实际生效值带出来, 供页面展示"当前生效"
      if (data.data.current)
        runtimeSystemConfig.value = { ...data.data.current }
      versionCheck.value = data.data.versionCheck || null
    }
  }
  catch (e: any) {
    console.error('加载系统配置失败:', e)
  }
  finally {
    systemConfigLoading.value = false
  }
}

async function handleSaveSystemConfig() {
  systemConfigSaving.value = true
  try {
    const { data } = await api.post('/api/admin/system-config', localSystemConfig.value)
    if (data?.ok) {
      // 回填服务端实际保存/生效后的值: 留空的地址/版本会被后端保留原值,
      // 不重新拉一次的话输入框会一直显示成空
      if (data.data?.saved)
        localSystemConfig.value = { ...localSystemConfig.value, ...data.data.saved }
      if (data.data?.current)
        runtimeSystemConfig.value = { ...data.data.current }
      showAlert('系统配置已保存并立即生效，无需重启项目', 'primary')
    }
    else {
      showAlert(data?.error || '保存失败', 'danger')
    }
  }
  catch (e: any) {
    showAlert(`保存失败: ${e.message || '未知错误'}`, 'danger')
  }
  finally {
    systemConfigSaving.value = false
  }
}

// 应用服务器建议的版本号(只替换资源日期段, 保存后需重连才生效)
async function handleApplySuggestedVersion() {
  systemConfigSaving.value = true
  try {
    const { data } = await api.post('/api/admin/system-config/apply-suggested-version')
    if (data?.ok) {
      if (data.data?.saved) {
        localSystemConfig.value = { ...localSystemConfig.value, clientVersion: data.data.saved.clientVersion }
        versionCheck.value = null
      }
      if (data.data?.current)
        runtimeSystemConfig.value = { ...data.data.current }
      showAlert('版本号已更新，重启或重连账号后生效', 'primary')
    }
    else {
      showAlert(data?.error || '应用失败', 'danger')
    }
  }
  catch (e: any) {
    showAlert(`应用失败: ${e.message || '未知错误'}`, 'danger')
  }
  finally {
    systemConfigSaving.value = false
  }
}

async function handleResetSystemConfig() {
  systemConfigSaving.value = true
  try {
    const { data } = await api.post('/api/admin/system-config/reset')
    if (data?.ok) {
      localSystemConfig.value = { ...data.data.saved }
      if (data.data?.current)
        runtimeSystemConfig.value = { ...data.data.current }
      showAlert('系统配置已重置为默认值', 'primary')
    }
    else {
      showAlert(data?.error || '重置失败', 'danger')
    }
  }
  catch (e: any) {
    showAlert(`重置失败: ${e.message || '未知错误'}`, 'danger')
  }
  finally {
    systemConfigSaving.value = false
  }
}

// ========== qcby 自动取码配置 ==========
interface QcbyAccountRow { accountId: string, wxid: string, ref: string, appid: string, protocol: string }
interface QcbyRefreshState { loading: boolean, ok?: boolean, message: string }

const qcbyConfigSaving = ref(false)
const qcbyConfigLoading = ref(false)
const qcbyRefreshStates = ref<Record<string, QcbyRefreshState>>({})

const qcbyProtocolOptions = [
  { label: 'mywc（公开无鉴权，用 wxid）', value: 'mywc' },
  { label: 'vx（JSLogin，用 wxid）', value: 'vx' },
  { label: 'yyb（应用宝，用 ref）', value: 'yyb' },
]

const qcbyProtocolRowOptions = [
  { label: '继承全局', value: '' },
  ...qcbyProtocolOptions,
]

const localQcbyConfig = ref({
  enabled: false,
  baseUrl: 'http://127.0.0.1:8110',
  protocol: 'mywc',
  intervalMs: 300000,
  runOnStart: true,
  appid: '',
  authHeader: '',
  codePath: '',
  accounts: [] as QcbyAccountRow[],
})

const qcbyAccountOptions = ref<{ label: string, value: string }[]>([])

const qcbyIntervalSec = computed({
  get: () => Math.round((Number(localQcbyConfig.value.intervalMs) || 0) / 1000),
  set: (v: number | string) => {
    localQcbyConfig.value.intervalMs = Math.max(30, Number(v) || 30) * 1000
  },
})

const qcbyBoundAccountCount = computed(() => localQcbyConfig.value.accounts
  .filter(row => row.accountId && (row.wxid || row.ref))
  .length)

const qcbyDuplicateAccountIds = computed(() => {
  const counts = new Map<string, number>()
  for (const row of localQcbyConfig.value.accounts) {
    const accountId = String(row.accountId || '').trim()
    if (accountId)
      counts.set(accountId, (counts.get(accountId) || 0) + 1)
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([accountId]) => accountId))
})

const enabledActivityCount = computed(() => [
  localSystemConfig.value.activityHeFeng,
  localSystemConfig.value.activityQingNiang,
  localSystemConfig.value.activityQianXing,
  localSystemConfig.value.activityYuLuoChengShi,
  localSystemConfig.value.activityGongYiXiaoHongHua,
  localSystemConfig.value.activityMengChong,
  localSystemConfig.value.activityMilkTea,
  localSystemConfig.value.activityMaple,
  localSystemConfig.value.activityMuge,
].filter(Boolean).length)

async function fetchQcbyAccountOptions() {
  try {
    const { data } = await api.get('/api/accounts')
    if (data?.ok && data.data?.accounts) {
      qcbyAccountOptions.value = data.data.accounts.map((a: any) => ({
        value: String(a.id),
        label: `${a.remark || a.nick || a.name || a.id}（ID:${a.id}）`,
      }))
    }
  }
  catch (e: any) {
    console.error('加载账号列表失败:', e)
  }
}

async function loadQcbyConfig() {
  qcbyConfigLoading.value = true
  try {
    const { data } = await api.get('/api/admin/qcby-config')
    if (data?.ok && data.data) {
      localQcbyConfig.value = {
        ...localQcbyConfig.value,
        ...data.data,
        accounts: Array.isArray(data.data.accounts)
          ? data.data.accounts.map((a: any) => ({
              accountId: String(a.accountId || ''),
              wxid: String(a.wxid || ''),
              ref: String(a.ref || ''),
              appid: String(a.appid || ''),
              protocol: String(a.protocol || ''),
            }))
          : [],
      }
    }
  }
  catch (e: any) {
    console.error('加载 qcby 取码配置失败:', e)
  }
  finally {
    qcbyConfigLoading.value = false
  }
}

function addQcbyAccount() {
  localQcbyConfig.value.accounts.push({ accountId: '', wxid: '', ref: '', appid: '', protocol: '' })
}

function removeQcbyAccount(index: number) {
  const [removed] = localQcbyConfig.value.accounts.splice(index, 1)
  if (removed?.accountId)
    delete qcbyRefreshStates.value[removed.accountId]
}

function qcbyAccountLabel(accountId: string) {
  return qcbyAccountOptions.value.find(option => option.value === accountId)?.label || accountId
}

function qcbyEffectiveProtocol(row: QcbyAccountRow) {
  return row.protocol || localQcbyConfig.value.protocol || 'mywc'
}

function qcbyUsesRef(row: QcbyAccountRow) {
  return qcbyEffectiveProtocol(row) === 'yyb'
}

function qcbyRowIssue(row: QcbyAccountRow) {
  const accountId = String(row.accountId || '').trim()
  if (!accountId)
    return '请选择农场账号'
  if (qcbyDuplicateAccountIds.value.has(accountId))
    return '该账号存在重复绑定'
  if (qcbyUsesRef(row) && !row.ref.trim())
    return '请填写 ref'
  if (!qcbyUsesRef(row) && !row.wxid.trim())
    return '请填写 wxid'
  if (!row.appid.trim() && !localQcbyConfig.value.appid.trim())
    return '请填写默认 appid 或该账号的 appid'
  if (!localQcbyConfig.value.baseUrl.trim())
    return '请填写服务地址'
  return ''
}

function qcbyRefreshState(accountId: string): QcbyRefreshState | undefined {
  return qcbyRefreshStates.value[accountId]
}

async function handleRefreshQcbyAccount(row: QcbyAccountRow) {
  const accountId = String(row.accountId || '').trim()
  const issue = qcbyRowIssue(row)
  if (issue) {
    toast.warning(issue)
    return
  }

  qcbyRefreshStates.value[accountId] = { loading: true, message: '正在保存配置并取码...' }
  try {
    const { data } = await api.post(
      `/api/admin/qcby-config/accounts/${encodeURIComponent(accountId)}/refresh`,
      localQcbyConfig.value,
    )
    if (data?.ok) {
      const action = data.refresh?.action
      const message = action === 'started'
        ? '已取码并启动账号'
        : action === 'restarted'
          ? '已取码并重启会话'
          : action === 'updated_only'
            ? '已取码，当前会话保持不变'
            : '已取码并更新账号'
      qcbyRefreshStates.value[accountId] = { loading: false, ok: true, message }
      toast.success(`${qcbyAccountLabel(accountId)}：${message}`)
    }
    else {
      const message = data?.error || data?.refresh?.reason || '热更新失败'
      qcbyRefreshStates.value[accountId] = { loading: false, ok: false, message }
      toast.error(message)
    }
  }
  catch (e: any) {
    const message = e?.response?.data?.error || e.message || '热更新失败'
    qcbyRefreshStates.value[accountId] = { loading: false, ok: false, message }
    toast.error(message)
  }
}

async function handleSaveQcbyConfig() {
  qcbyConfigSaving.value = true
  try {
    const { data } = await api.post('/api/admin/qcby-config', localQcbyConfig.value)
    if (data?.ok) {
      const r = data.reload
      if (r && r.ok) {
        showAlert(`qcby 取码配置已保存并热重载生效（启用=${r.enabled ? '是' : '否'}，账号=${r.accounts}），无需重启`, 'primary')
      }
      else {
        showAlert('qcby 取码配置已保存，但调度器热重载未生效，可能需要重启', 'danger')
      }
      await loadQcbyConfig()
    }
    else {
      showAlert(`保存失败: ${data?.error || '未知错误'}`, 'danger')
    }
  }
  catch (e: any) {
    showAlert(`保存失败: ${e.message || '未知错误'}`, 'danger')
  }
  finally {
    qcbyConfigSaving.value = false
  }
}

onMounted(() => {
  fetchCards()
  fetchUsers()
  fetchLoginLogs()
  loadSystemConfig()
  loadQcbyConfig()
  fetchQcbyAccountOptions()
  fetchCardClaimStatus()
})
</script>

<template>
  <div class="admin-panel">
    <div class="mb-4">
      <h1 class="flex items-center gap-2 text-2xl text-gray-900 font-bold dark:text-gray-100">
        <div class="i-fas-user-shield text-lg" />
        后台管理
      </h1>
    </div>

    <div class="border border-gray-200 rounded-lg bg-white shadow dark:border-gray-700 dark:bg-gray-800">
      <div class="border-b border-gray-200 dark:border-gray-700">
        <nav class="scrollbar-none flex flex-nowrap snap-x snap-mandatory gap-1 overflow-x-auto p-2 pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            class="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-all"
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

      <div class="p-4">
        <!-- 卡密管理 -->
        <div v-if="activeTab === 'card'" class="space-y-4">
          <div class="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center sm:gap-0">
            <h3 class="text-lg text-gray-800 font-semibold dark:text-gray-200">
              卡密管理
            </h3>
            <div class="flex gap-2">
              <BaseButton variant="secondary" size="sm" @click="fetchCards">
                刷新
              </BaseButton>
              <BaseButton variant="primary" size="sm" @click="showCreateModal = true">
                创建卡密
              </BaseButton>
            </div>
          </div>

          <!-- 卡密领取功能开关 -->
          <div class="flex items-center justify-between border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
            <div>
              <h4 class="text-sm text-gray-900 font-medium dark:text-white">
                卡密领取功能
              </h4>
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                开启后，用户注册时可免费领取一张时间卡密
              </p>
            </div>
            <div class="flex items-center gap-3">
              <span class="text-xs text-gray-500">
                库存: <span class="font-medium" :class="unusedTimeCardsCount > 0 ? 'text-green-600' : 'text-red-600'">{{ unusedTimeCardsCount }}</span> 张
              </span>
              <BaseSwitch
                v-model="cardClaimEnabled"
                :disabled="cardClaimLoading"
                @update:model-value="toggleCardClaimStatus"
              />
            </div>
          </div>

          <div class="flex gap-2">
            <button
              class="rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
              :class="cardTypeFilter === 'all'
                ? 'text-white'
                : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
              :style="cardTypeFilter === 'all' ? { backgroundColor: 'var(--theme-primary)' } : {}"
              @click="cardTypeFilter = 'all'"
            >
              全部
            </button>
            <button
              class="rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
              :class="cardTypeFilter === 'time'
                ? 'text-white'
                : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
              :style="cardTypeFilter === 'time' ? { backgroundColor: 'var(--theme-primary)' } : {}"
              @click="cardTypeFilter = 'time'"
            >
              时间卡密
            </button>
            <button
              class="rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
              :class="cardTypeFilter === 'quota'
                ? 'text-white'
                : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
              :style="cardTypeFilter === 'quota' ? { backgroundColor: 'var(--theme-primary)' } : {}"
              @click="cardTypeFilter = 'quota'"
            >
              配额卡密
            </button>
          </div>

          <div class="flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 shadow dark:bg-gray-800">
            <input
              v-model="searchQuery"
              placeholder="搜索卡密、描述或使用者..."
              class="h-8 w-64 border border-gray-300 rounded-lg bg-white px-3 text-sm text-gray-900 outline-none transition-all dark:border-gray-600 focus:border-green-500 dark:bg-gray-700 dark:text-white focus:ring-2 focus:ring-green-500/20"
            >
            <select
              v-model="filterStatus"
              class="h-8 border border-gray-300 rounded-lg bg-white px-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
            >
              <option value="all">
                全部状态
              </option>
              <option value="unused">
                未使用
              </option>
              <option value="used">
                已使用
              </option>
              <option value="enabled">
                已启用
              </option>
              <option value="disabled">
                已禁用
              </option>
            </select>
          </div>

          <div v-if="selectedCards.size > 0" class="flex items-center gap-3 rounded-lg p-3" style="background-color: rgba(var(--theme-primary-rgb, 59, 130, 246), 0.1);">
            <span style="color: var(--theme-primary);">
              已选择 {{ selectedCards.size }} 个卡密
            </span>
            <BaseButton variant="secondary" size="sm" @click="copySelectedCards">
              一键复制
            </BaseButton>
            <BaseButton variant="danger" size="sm" @click="deleteSelectedCards">
              批量删除
            </BaseButton>
            <button
              class="ml-auto text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700"
              @click="selectedCards.clear(); selectAll = false"
            >
              清除选择
            </button>
          </div>

          <div v-if="cardsLoading" class="py-8 text-center text-gray-500">
            <div i-svg-spinners-90-ring-with-bg class="mb-2 inline-block text-2xl" />
            <div>加载中...</div>
          </div>

          <div v-else class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
            <div class="overflow-x-auto">
              <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead class="bg-gray-50 dark:bg-gray-700">
                  <tr>
                    <th class="px-3 py-2 text-left">
                      <input
                        v-model="selectAll"
                        type="checkbox"
                        class="border-gray-300 rounded"
                        @change="toggleSelectAll"
                      >
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      卡密
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      描述
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      类型
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      数值
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      状态
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      使用者
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      生成时间
                    </th>
                    <th class="px-4 py-2 text-left text-xs text-gray-500 font-medium dark:text-gray-300">
                      使用时间
                    </th>
                    <th class="px-4 py-2 text-right text-xs text-gray-500 font-medium dark:text-gray-300">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                  <tr v-for="card in filteredCards" :key="card.code" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td class="px-3 py-2">
                      <input
                        :checked="selectedCards.has(card.code)"
                        type="checkbox"
                        class="border-gray-300 rounded"
                        @change="toggleSelectCard(card.code)"
                      >
                    </td>
                    <td class="whitespace-nowrap px-4 py-2">
                      <code class="rounded bg-gray-100 px-2 py-0.5 text-xs dark:bg-gray-700">{{ card.code }}</code>
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-sm text-gray-900 dark:text-white">
                      {{ card.description }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-2">
                      <span
                        class="inline-flex rounded-full px-2 py-0.5 text-xs"
                        :class="card.type === 'quota' ? 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200' : 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200'"
                      >
                        {{ getCardTypeLabel(card) }}
                      </span>
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-sm text-gray-900 dark:text-white">
                      {{ getCardValueLabel(card) }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-2">
                      <span
                        class="inline-flex rounded-full px-2 py-0.5 text-xs"
                        :class="card.enabled ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200' : 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'"
                      >
                        {{ card.enabled ? '启用' : '禁用' }}
                      </span>
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-sm text-gray-500 dark:text-gray-400">
                      {{ card.usedBy || '-' }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-sm text-gray-500 dark:text-gray-400">
                      {{ card.createdAt ? new Date(card.createdAt).toLocaleString() : '-' }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-sm text-gray-500 dark:text-gray-400">
                      {{ card.usedAt ? new Date(card.usedAt).toLocaleString() : '-' }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-2 text-right text-sm">
                      <button class="mr-2 hover:opacity-80" style="color: var(--theme-primary);" @click="copyCode(card.code)">
                        复制
                      </button>
                      <button class="mr-2 hover:opacity-80" style="color: var(--theme-primary);" @click="toggleCardStatus(card)">
                        {{ card.enabled ? '禁用' : '启用' }}
                      </button>
                      <button class="text-red-600 dark:text-red-400 hover:text-red-900" @click="deleteCard(card)">
                        删除
                      </button>
                    </td>
                  </tr>
                  <tr v-if="filteredCards.length === 0">
                    <td colspan="10" class="px-4 py-4 text-center text-gray-500 dark:text-gray-400">
                      暂无卡密
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div
            v-if="showCreateModal"
            class="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50"
            @click.self="showCreateModal = false"
          >
            <div class="max-w-md w-full rounded-lg bg-white p-5 dark:bg-gray-800" @click.stop>
              <h2 class="mb-4 text-lg text-gray-900 font-bold dark:text-white">
                创建卡密
              </h2>
              <div class="space-y-3">
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    描述
                  </label>
                  <BaseInput
                    v-model="newCard.description"
                    placeholder="例如：月卡-2024"
                  />
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    卡密类型
                  </label>
                  <div class="flex gap-4">
                    <label class="flex cursor-pointer items-center gap-2">
                      <input
                        v-model="newCard.type"
                        type="radio"
                        value="time"
                        class="text-blue-600 focus:ring-blue-500"
                      >
                      <span class="text-sm text-gray-700 dark:text-gray-300">时间卡（增加使用时长）</span>
                    </label>
                    <label class="flex cursor-pointer items-center gap-2">
                      <input
                        v-model="newCard.type"
                        type="radio"
                        value="quota"
                        class="text-orange-600 focus:ring-orange-500"
                      >
                      <span class="text-sm text-gray-700 dark:text-gray-300">额度卡（增加账号额度）</span>
                    </label>
                  </div>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    {{ newCard.type === 'quota' ? '额度数量' : '天数' }}
                  </label>
                  <BaseInput
                    v-model.number="newCard.days"
                    type="number"
                    :placeholder="newCard.type === 'quota' ? '可添加的账号数量' : '天数'"
                  />
                  <p v-if="newCard.type === 'time'" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    输入-1表示永久，其他数字表示天数
                  </p>
                  <p v-else class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    用户使用后可增加的账号额度数量
                  </p>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    数量
                  </label>
                  <BaseInput
                    v-model.number="newCard.count"
                    type="number"
                    min="1"
                    max="100"
                    placeholder="数量"
                  />
                  <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    批量创建数量（1-100），批量创建后会自动导出文件
                  </p>
                </div>
              </div>
              <div class="mt-5 flex justify-end space-x-3">
                <BaseButton variant="secondary" size="sm" @click="showCreateModal = false">
                  取消
                </BaseButton>
                <BaseButton variant="primary" size="sm" @click="createCard">
                  创建
                </BaseButton>
              </div>
            </div>
          </div>
        </div>

        <!-- 用户管理 -->
        <div v-else-if="activeTab === 'user'" class="space-y-4">
          <div class="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center sm:gap-0">
            <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
              用户管理
            </h3>
            <BaseButton variant="primary" size="sm" @click="fetchUsers">
              刷新
            </BaseButton>
          </div>

          <div v-if="usersLoading" class="py-8 text-center text-gray-500">
            <div i-svg-spinners-90-ring-with-bg class="mb-2 inline-block text-2xl" />
            <div>加载中...</div>
          </div>

          <div v-else class="overflow-hidden border border-gray-200 rounded-lg dark:border-gray-700">
            <div class="overflow-x-auto">
              <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead class="bg-gray-50 dark:bg-gray-700">
                  <tr>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      用户名
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      角色
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      额度
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      时长
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      过期时间
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      状态
                    </th>
                    <th class="px-3 py-2 text-right text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody class="bg-white divide-y divide-gray-200 dark:bg-gray-800 dark:divide-gray-700">
                  <tr v-for="user in users" :key="user.username">
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 font-medium dark:text-white">
                      {{ user.username }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 dark:text-white">
                      <span
                        class="inline-flex rounded-full px-2 text-xs font-semibold leading-5"
                        :class="user.role === 'admin' ? 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200' : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200'"
                      >
                        {{ user.role === 'admin' ? '管理员' : '用户' }}
                      </span>
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 dark:text-white">
                      <span
                        class="inline-flex rounded-full px-2 text-xs font-semibold leading-5"
                        :class="user.role === 'admin' ? 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200' : 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200'"
                      >
                        {{ user.role === 'admin' ? '无限制' : `${user.accountLimit || 2}个` }}
                      </span>
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 dark:text-white">
                      {{ user.card ? getDaysLabel(user.card.days) : '无' }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm" :class="isExpired(user.card) ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'">
                      {{ formatDate(user.card?.expiresAt || null) }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2">
                      <span
                        v-if="user.card"
                        class="inline-flex rounded-full px-2 text-xs font-semibold leading-5"
                        :class="user.card.enabled === false ? 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200' : (isExpired(user.card) ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200' : 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200')"
                      >
                        {{ user.card.enabled === false ? '封禁' : (isExpired(user.card) ? '已过期' : '正常') }}
                      </span>
                      <span v-else class="text-gray-500 dark:text-gray-400">-</span>
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-right text-sm font-medium">
                      <button
                        class="mr-3 text-blue-600 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-300"
                        @click="openEditModal(user)"
                      >
                        编辑
                      </button>
                      <button
                        v-if="user.card"
                        class="mr-3 text-yellow-600 dark:text-yellow-400 hover:text-yellow-900 dark:hover:text-yellow-300"
                        @click="toggleUserStatus(user)"
                      >
                        {{ user.card.enabled === false ? '解封' : '封禁' }}
                      </button>
                      <button
                        v-if="user.username !== currentUsername"
                        class="text-red-600 dark:text-red-400 hover:text-red-900 dark:hover:text-red-300"
                        @click="deleteUser(user)"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                  <tr v-if="users.length === 0">
                    <td colspan="8" class="px-3 py-4 text-center text-gray-500 dark:text-gray-400">
                      暂无用户
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div
            v-if="showEditModal"
            class="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50"
            @click.self="showEditModal = false"
          >
            <div class="max-w-md w-full rounded-lg bg-white p-5 dark:bg-gray-800" @click.stop>
              <h2 class="mb-4 text-lg text-gray-900 font-bold dark:text-white">
                编辑用户：{{ selectedUser?.username }}
              </h2>
              <div class="space-y-3">
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    用户名
                  </label>
                  <BaseInput
                    v-model="editForm.newUsername"
                    placeholder="输入新用户名（留空则不修改）"
                  />
                  <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    用户名只能包含字母、数字和下划线，长度3-32位
                  </p>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    新密码
                  </label>
                  <BaseInput
                    v-model="editForm.password"
                    type="password"
                    placeholder="输入新密码（留空则不修改）"
                  />
                  <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    密码长度至少6位，需包含大写字母、小写字母、数字、特殊符号中的至少两种
                  </p>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    账号额度
                  </label>
                  <BaseInput
                    v-model.number="editForm.accountLimit"
                    type="number"
                    min="1"
                    placeholder="可添加的账号数量"
                  />
                  <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    用户最多可添加的农场账号数量
                  </p>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-gray-700 font-medium dark:text-gray-300">
                    过期时间
                  </label>
                  <div class="flex items-center gap-3">
                    <input
                      v-model="editForm.isPermanent"
                      type="checkbox"
                      class="border-gray-300 rounded text-blue-600 focus:ring-blue-500"
                    >
                    <span class="text-sm text-gray-600 dark:text-gray-400">永久有效</span>
                  </div>
                  <input
                    v-if="!editForm.isPermanent"
                    v-model="editForm.expiresAt"
                    type="datetime-local"
                    class="mt-2 w-full border border-gray-200 rounded-lg bg-white px-3 py-2 text-sm dark:border-gray-600 focus:border-blue-500 dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                  >
                </div>
              </div>
              <div class="mt-5 flex justify-end space-x-3">
                <BaseButton variant="secondary" size="sm" @click="showEditModal = false">
                  取消
                </BaseButton>
                <BaseButton
                  variant="primary"
                  size="sm"
                  :disabled="editLoading"
                  @click="handleEdit"
                >
                  {{ editLoading ? '保存中...' : '保存' }}
                </BaseButton>
              </div>
            </div>
          </div>
        </div>

        <!-- 登录日志 -->
        <div v-else-if="activeTab === 'log'" class="space-y-4">
          <div class="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center sm:gap-0">
            <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
              登录日志
            </h3>
            <div class="flex items-center gap-2">
              <BaseButton
                variant="danger"
                size="sm"
                @click="openClearLogsConfirm"
              >
                清空日志
              </BaseButton>
              <BaseButton
                variant="primary"
                size="sm"
                :loading="loginLogsLoading"
                @click="fetchLoginLogs"
              >
                刷新
              </BaseButton>
            </div>
          </div>

          <div class="overflow-hidden border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-800">
            <div class="overflow-x-auto">
              <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead class="bg-gray-50 dark:bg-gray-900">
                  <tr>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      时间
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      事件
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      用户名
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      错误类型
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      IP地址
                    </th>
                    <th class="px-3 py-2 text-left text-xs text-gray-500 font-medium uppercase dark:text-gray-300">
                      浏览器
                    </th>
                  </tr>
                </thead>
                <tbody class="bg-white divide-y divide-gray-200 dark:bg-gray-800 dark:divide-gray-700">
                  <tr v-if="loginLogsLoading">
                    <td colspan="6" class="px-3 py-8 text-center text-gray-500 dark:text-gray-400">
                      加载中...
                    </td>
                  </tr>
                  <tr v-else-if="loginLogs.length === 0">
                    <td colspan="6" class="px-3 py-8 text-center text-gray-500 dark:text-gray-400">
                      暂无登录日志
                    </td>
                  </tr>
                  <tr v-for="log in loginLogs" :key="log.id">
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 dark:text-white">
                      {{ formatLogTime(log.timestamp) }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2">
                      <span
                        class="inline-flex rounded-full px-2 text-xs font-semibold leading-5"
                        :class="getEventClass(log.event)"
                      >
                        {{ getEventLabel(log.event) }}
                      </span>
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 font-medium dark:text-white">
                      {{ log.username }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-900 dark:text-white">
                      {{ getErrorTypeLabel(log.errorType) }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-600 font-mono dark:text-gray-300">
                      {{ log.ip }}
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 text-sm text-gray-600 dark:text-gray-300">
                      {{ parseBrowser(log.userAgent) }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="loginLogsTotal > 0" class="border-t border-gray-200 px-4 py-3 text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              共 {{ loginLogsTotal }} 条记录
            </div>
          </div>

          <!-- 清空日志确认弹窗 -->
          <div
            v-if="showClearLogsConfirm"
            class="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50"
            @click.self="showClearLogsConfirm = false"
          >
            <div class="max-w-md w-full rounded-lg bg-white p-5 dark:bg-gray-800" @click.stop>
              <h2 class="mb-4 text-lg text-gray-900 font-bold dark:text-white">
                确认清空日志
              </h2>
              <p class="mb-4 text-gray-600 dark:text-gray-300">
                确定要清空所有登录日志吗？此操作不可恢复。
              </p>
              <p class="mb-4 text-sm text-gray-500 dark:text-gray-400">
                当前共有 {{ loginLogsTotal }} 条记录
              </p>
              <div class="flex justify-end space-x-3">
                <BaseButton variant="secondary" size="sm" @click="showClearLogsConfirm = false">
                  取消
                </BaseButton>
                <BaseButton
                  variant="danger"
                  size="sm"
                  :loading="clearLogsLoading"
                  @click="confirmClearLogs"
                >
                  确认清空
                </BaseButton>
              </div>
            </div>
          </div>
        </div>

        <!-- 系统配置 -->
        <div v-else-if="activeTab === 'system'" class="mx-auto max-w-6xl space-y-5">
          <div class="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
                系统设置
              </h3>
              <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                管理客户端参数、活动入口与 qcby 取码服务
              </p>
            </div>
            <div class="inline-flex items-center gap-2 rounded-full bg-green-50 px-3 py-1 text-xs text-green-700 dark:bg-green-500/10 dark:text-green-300">
              <span class="h-1.5 w-1.5 rounded-full bg-green-500" />
              保存后立即生效
            </div>
          </div>

          <section class="border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-800">
            <div class="flex flex-wrap items-start justify-between gap-3 border-b border-gray-100 p-4 dark:border-gray-700/70 sm:p-5">
              <div class="min-w-0 flex items-start gap-3">
                <div class="h-9 w-9 flex shrink-0 items-center justify-center rounded-md bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                  <div class="i-carbon-settings text-lg" />
                </div>
                <div class="min-w-0">
                  <h4 class="text-base text-gray-900 font-semibold dark:text-gray-100">
                    客户端参数
                  </h4>
                  <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    连接游戏网关时使用的基础环境
                  </p>
                </div>
              </div>
              <div class="rounded-md bg-gray-100 px-2.5 py-1 text-xs text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                {{ localSystemConfig.platform.toUpperCase() }} · {{ localSystemConfig.os }}
              </div>
            </div>

            <div class="p-4 space-y-4 sm:p-5">
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                <BaseInput
                  v-model="localSystemConfig.serverUrl"
                  label="服务器地址"
                  type="text"
                  placeholder="wss://..."
                  class="md:col-span-2"
                />
                <BaseInput
                  v-model="localSystemConfig.clientVersion"
                  label="客户端版本"
                  type="text"
                  placeholder="1.14.2.15_20260922"
                  class="md:col-span-2"
                />
                <div v-if="runtimeSystemConfig" class="rounded-md bg-gray-100 px-3 py-2 text-xs text-gray-600 md:col-span-2 dark:bg-gray-700/60 dark:text-gray-300">
                  当前生效：{{ runtimeSystemConfig.serverUrl }} · {{ runtimeSystemConfig.clientVersion }}
                  <span v-if="runtimeSystemConfig.clientVersion !== localSystemConfig.clientVersion || runtimeSystemConfig.serverUrl !== localSystemConfig.serverUrl" class="ml-1 text-amber-600 dark:text-amber-400">（与输入框不同，保存后才会生效）</span>
                </div>
                <!-- 服务器只在登录/心跳时下发资源版本日期, 据此提示版本号是否落后 -->
                <div
                  v-if="versionCheck && versionCheck.outdated"
                  class="flex flex-wrap items-center gap-2 border border-amber-200 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 md:col-span-2 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
                >
                  <span>服务器资源版本已更新到 {{ versionCheck.remoteDate }}，当前版本号还停在 {{ versionCheck.localDate }}。</span>
                  <button
                    type="button"
                    class="rounded bg-amber-600 px-2 py-1 text-white font-medium hover:bg-amber-700 disabled:opacity-50"
                    :disabled="systemConfigSaving"
                    @click="handleApplySuggestedVersion"
                  >
                    用 {{ versionCheck.suggested }}
                  </button>
                  <span class="text-amber-700/80 dark:text-amber-400/80">（只替换日期段，若仍登录失败需手动填完整版本号）</span>
                </div>
                <div class="flex flex-col gap-1.5">
                  <label class="text-sm text-gray-700 font-medium dark:text-gray-300">平台</label>
                  <div class="w-fit inline-flex gap-1 rounded-md bg-gray-100 p-1 dark:bg-gray-900/60">
                    <button
                      v-for="option in platformOptions"
                      :key="option.value"
                      class="min-w-16 rounded px-3 py-1.5 text-sm transition-colors"
                      :class="localSystemConfig.platform === option.value
                        ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-white'
                        : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'"
                      @click="localSystemConfig.platform = option.value"
                    >
                      {{ option.label }}
                    </button>
                  </div>
                </div>
                <div class="flex flex-col gap-1.5">
                  <label class="text-sm text-gray-700 font-medium dark:text-gray-300">系统</label>
                  <div class="w-fit inline-flex gap-1 rounded-md bg-gray-100 p-1 dark:bg-gray-900/60">
                    <button
                      v-for="option in osOptions"
                      :key="option.value"
                      class="min-w-16 rounded px-3 py-1.5 text-sm transition-colors"
                      :class="localSystemConfig.os === option.value
                        ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-white'
                        : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'"
                      @click="localSystemConfig.os = option.value"
                    >
                      {{ option.label }}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div class="flex flex-wrap justify-end gap-2 border-t border-gray-100 px-4 py-3 dark:border-gray-700/70 sm:px-5">
              <BaseButton
                variant="secondary"
                size="sm"
                :loading="systemConfigSaving"
                @click="handleResetSystemConfig"
              >
                恢复默认
              </BaseButton>
              <BaseButton
                variant="primary"
                size="sm"
                :loading="systemConfigSaving"
                @click="handleSaveSystemConfig"
              >
                保存参数
              </BaseButton>
            </div>
          </section>

          <section class="border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-800">
            <div class="flex flex-wrap items-start justify-between gap-3 border-b border-gray-100 p-4 dark:border-gray-700/70 sm:p-5">
              <div class="min-w-0 flex items-start gap-3">
                <div class="h-9 w-9 flex shrink-0 items-center justify-center rounded-md bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-300">
                  <div class="i-carbon-events text-lg" />
                </div>
                <div class="min-w-0">
                  <h4 class="text-base text-gray-900 font-semibold dark:text-gray-100">
                    活动入口
                  </h4>
                  <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    控制侧边栏中显示的活动页面
                  </p>
                </div>
              </div>
              <div class="rounded-md bg-amber-50 px-2.5 py-1 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
                {{ enabledActivityCount }} / 7 已开启
              </div>
            </div>

            <div class="px-4 divide-y divide-gray-100 sm:px-5 dark:divide-gray-700/70">
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    荷风游记
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityHeFeng" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    青酿换万金
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityQingNiang" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    千星游记
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityQianXing" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    雨落成诗
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityYuLuoChengShi" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    公益小红花
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityGongYiXiaoHongHua" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    萌宠游记
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    侧边栏活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityMengChong" />
              </div>
              <div class="min-h-14 flex items-center justify-between gap-4 py-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    奶茶热销中
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    限时活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityMilkTea" />
              </div>
            </div>

            <div class="border border-gray-200 rounded-lg p-4 dark:border-gray-700">
              <div class="flex items-center justify-between gap-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    以薯换福
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    限时活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityMaple" />
              </div>
            </div>

            <div class="border border-gray-200 rounded-lg p-4 dark:border-gray-700">
              <div class="flex items-center justify-between gap-3">
                <div class="min-w-0">
                  <h5 class="text-sm text-gray-900 font-medium dark:text-white">
                    牧歌初启
                  </h5>
                  <p class="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                    限时活动入口
                  </p>
                </div>
                <BaseSwitch v-model="localSystemConfig.activityMuge" />
              </div>
            </div>

            <div class="flex flex-wrap justify-end gap-2 border-t border-gray-100 px-4 py-3 dark:border-gray-700/70 sm:px-5">
              <BaseButton
                variant="secondary"
                size="sm"
                :loading="activitySaving"
                @click="handleResetActivityConfig"
              >
                全部开启
              </BaseButton>
              <BaseButton
                variant="primary"
                size="sm"
                :loading="activitySaving"
                @click="handleSaveActivityConfig"
              >
                保存活动
              </BaseButton>
            </div>
          </section>

          <section class="border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-800">
            <div class="flex flex-wrap items-start justify-between gap-3 border-b border-gray-100 p-4 dark:border-gray-700/70 sm:p-5">
              <div class="min-w-0 flex items-start gap-3">
                <div class="h-9 w-9 flex shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-300">
                  <div class="i-carbon-password text-lg" />
                </div>
                <div class="min-w-0">
                  <h4 class="text-base text-gray-900 font-semibold dark:text-gray-100">
                    qcby 自动取码
                  </h4>
                  <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    按账号绑定取码身份，支持单账号热更新
                  </p>
                </div>
              </div>
              <div class="flex flex-wrap gap-2">
                <span
                  class="rounded-md px-2.5 py-1 text-xs"
                  :class="localQcbyConfig.enabled
                    ? 'bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-300'
                    : 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300'"
                >
                  {{ localQcbyConfig.enabled ? '自动取码已启用' : '自动取码已关闭' }}
                </span>
                <span class="rounded-md bg-blue-50 px-2.5 py-1 text-xs text-blue-700 dark:bg-blue-500/10 dark:text-blue-300">
                  {{ qcbyBoundAccountCount }} 个账号
                </span>
              </div>
            </div>

            <div class="p-4 space-y-4 sm:p-5">
              <div class="flex flex-wrap items-center gap-x-6 gap-y-3">
                <BaseSwitch v-model="localQcbyConfig.enabled" label="启用自动取码" />
                <BaseSwitch v-model="localQcbyConfig.runOnStart" label="启动时立即取码" />
              </div>

              <div>
                <div class="mb-3 flex items-center gap-2">
                  <span class="text-sm text-gray-900 font-semibold dark:text-gray-100">服务连接</span>
                  <span class="h-px flex-1 bg-gray-100 dark:bg-gray-700/70" />
                </div>
                <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <BaseInput
                    v-model="localQcbyConfig.baseUrl"
                    label="服务地址"
                    type="text"
                    placeholder="http://127.0.0.1:8110"
                    class="md:col-span-2"
                  />
                  <BaseSelect
                    v-model="localQcbyConfig.protocol"
                    label="默认协议"
                    :options="qcbyProtocolOptions"
                  />
                  <BaseInput
                    v-model="qcbyIntervalSec"
                    label="取码间隔（秒）"
                    type="number"
                    placeholder="300"
                  />
                  <BaseInput
                    v-model="localQcbyConfig.appid"
                    label="默认 appid"
                    type="text"
                    placeholder="wx0132aa93a8b214ae"
                  />
                  <BaseInput
                    v-model="localQcbyConfig.codePath"
                    label="code 提取路径"
                    type="text"
                    placeholder="可选，例如 Data.Code"
                  />
                  <BaseInput
                    v-model="localQcbyConfig.authHeader"
                    label="鉴权头"
                    type="text"
                    placeholder="可选，Header-Name: value 或 Cookie"
                    class="md:col-span-2"
                  />
                </div>
              </div>

              <div class="border-t border-gray-100 pt-4 dark:border-gray-700/70">
                <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span class="text-sm text-gray-900 font-semibold dark:text-gray-100">账号绑定</span>
                    <span class="ml-2 text-xs text-gray-400">{{ localQcbyConfig.accounts.length }} 条配置</span>
                  </div>
                  <BaseButton variant="secondary" size="sm" @click="addQcbyAccount">
                    <div class="i-carbon-add mr-1.5" />
                    添加账号
                  </BaseButton>
                </div>

                <div
                  v-if="!localQcbyConfig.accounts.length"
                  class="border border-gray-300 rounded-md border-dashed px-4 py-8 text-center text-sm text-gray-400 dark:border-gray-600"
                >
                  暂无账号绑定
                </div>

                <div v-else class="space-y-3">
                  <article
                    v-for="(row, index) in localQcbyConfig.accounts"
                    :key="`${row.accountId}-${index}`"
                    class="border border-gray-200 rounded-lg p-3 dark:border-gray-700 sm:p-4"
                  >
                    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div class="min-w-0 flex items-center gap-2">
                        <span class="h-6 w-6 flex shrink-0 items-center justify-center rounded-md bg-gray-100 text-xs text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                          {{ index + 1 }}
                        </span>
                        <span class="truncate text-sm text-gray-700 font-medium dark:text-gray-200">
                          {{ row.accountId ? qcbyAccountLabel(row.accountId) : '未选择账号' }}
                        </span>
                        <span
                          v-if="row.accountId"
                          class="rounded px-1.5 py-0.5 text-[11px]"
                          :class="qcbyRowIssue(row)
                            ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'
                            : 'bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-300'"
                        >
                          {{ qcbyRowIssue(row) ? '待完善' : '已就绪' }}
                        </span>
                      </div>
                      <button
                        type="button"
                        class="h-8 w-8 inline-flex items-center justify-center rounded-md text-gray-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-500/10"
                        title="删除该账号配置"
                        @click="removeQcbyAccount(index)"
                      >
                        <div class="i-carbon-trash-can" />
                      </button>
                    </div>

                    <div class="grid grid-cols-1 gap-3 md:grid-cols-12">
                      <BaseSelect
                        v-model="row.accountId"
                        label="农场账号"
                        :options="qcbyAccountOptions"
                        placeholder="选择账号"
                        class="md:col-span-5"
                      />
                      <BaseSelect
                        v-model="row.protocol"
                        label="协议"
                        :options="qcbyProtocolRowOptions"
                        class="md:col-span-3"
                      />
                      <BaseInput
                        v-if="qcbyUsesRef(row)"
                        v-model="row.ref"
                        label="ref"
                        type="text"
                        placeholder="应用宝 ref"
                        class="md:col-span-4"
                      />
                      <BaseInput
                        v-else
                        v-model="row.wxid"
                        label="wxid"
                        type="text"
                        placeholder="微信 wxid"
                        class="md:col-span-4"
                      />
                      <BaseInput
                        v-model="row.appid"
                        label="账号 appid（可选）"
                        type="text"
                        placeholder="留空继承默认 appid"
                        class="md:col-span-8"
                      />
                      <div class="flex flex-col justify-end gap-1.5 md:col-span-4">
                        <BaseButton
                          variant="outline"
                          size="sm"
                          block
                          :loading="qcbyRefreshState(row.accountId)?.loading"
                          :disabled="!!qcbyRowIssue(row)"
                          title="保存当前配置，并只为该账号立即取码"
                          @click="handleRefreshQcbyAccount(row)"
                        >
                          <div v-if="!qcbyRefreshState(row.accountId)?.loading" class="i-carbon-renew mr-1.5" />
                          热更新
                        </BaseButton>
                      </div>
                    </div>

                    <div class="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <template v-if="qcbyRefreshState(row.accountId)?.loading">
                        <div class="i-svg-spinners-ring-resize text-blue-500" />
                        <span class="text-blue-600 dark:text-blue-300">{{ qcbyRefreshState(row.accountId)?.message }}</span>
                      </template>
                      <template v-else-if="qcbyRefreshState(row.accountId)?.message">
                        <div
                          class="h-1.5 w-1.5 rounded-full"
                          :class="qcbyRefreshState(row.accountId)?.ok ? 'bg-green-500' : 'bg-red-500'"
                        />
                        <span :class="qcbyRefreshState(row.accountId)?.ok ? 'text-green-600 dark:text-green-300' : 'text-red-600 dark:text-red-300'">
                          {{ qcbyRefreshState(row.accountId)?.message }}
                        </span>
                      </template>
                      <span v-else :class="qcbyRowIssue(row) ? 'text-amber-600 dark:text-amber-300' : 'text-gray-400'">
                        {{ qcbyRowIssue(row) || `${qcbyEffectiveProtocol(row).toUpperCase()} · 配置完整` }}
                      </span>
                    </div>
                  </article>
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 px-4 py-3 dark:border-gray-700/70 sm:px-5">
              <p class="text-xs text-gray-400">
                单账号“热更新”只刷新当前账号，不会触发其他账号登录
              </p>
              <div class="flex flex-wrap justify-end gap-2">
                <BaseButton
                  variant="secondary"
                  size="sm"
                  :loading="qcbyConfigLoading"
                  @click="loadQcbyConfig"
                >
                  重新加载
                </BaseButton>
                <BaseButton
                  variant="primary"
                  size="sm"
                  :loading="qcbyConfigSaving"
                  @click="handleSaveQcbyConfig"
                >
                  保存并热更新全部
                </BaseButton>
              </div>
            </div>
          </section>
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

<style scoped lang="postcss">
</style>
