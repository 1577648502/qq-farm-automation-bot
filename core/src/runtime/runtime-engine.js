const { fork } = require('node:child_process')
const path = require('node:path')
const process = require('node:process');
const { Worker } = require('node:worker_threads')
const store = require('../models/store')
const { updateRuntimeConfig } = require('../config/config')
const { sendPushooMessage } = require('../services/push')
const { MiniProgramLoginSession } = require('../services/qrlogin')
const { createDataProvider } = require('./data-provider')
const { createReloginReminderService } = require('./relogin-reminder')
const { createRuntimeState } = require('./runtime-state')
const { createWorkerManager } = require('./worker-manager')
const { createStealthMode } = require('./stealth-mode')
const { loadQcbyCodeConfig } = require('../services/qcby-code-config')
const { createQcbyCodeScheduler } = require('./qcby-code-scheduler')

const OPERATION_KEYS = ['harvest', 'water', 'weed', 'bug', 'fertilize', 'plant', 'steal', 'helpWater', 'helpWeed', 'helpBug', 'taskClaim', 'sell', 'upgrade', 'ranchHarvest', 'ranchProduce', 'ranchFeed', 'ranchSell', 'ranchBuyCubs', 'ranchPlace', 'ranchClean', 'ranchSteal', 'ranchStroke', 'ranchHazard', 'ranchRotation', 'ranchTask', 'ranchIllustrated', 'ranchBuilding', 'ranchRegion', 'ranchGrass']

function createRuntimeEngine(options = {}) {
  const processRef = options.processRef || process
  const mainEntryPath = options.mainEntryPath || path.join(__dirname, '../../client.js')
  const workerScriptPath = options.workerScriptPath || path.join(__dirname, '../core/worker.js')
  const runtimeMode = String(options.runtimeMode || processRef.env.FARM_RUNTIME_MODE || 'thread').toLowerCase()
  const onStatusSync = typeof options.onStatusSync === 'function' ? options.onStatusSync : null
  const onLog = typeof options.onLog === 'function' ? options.onLog : null
  const onAccountLog = typeof options.onAccountLog === 'function' ? options.onAccountLog : null
  const startAdminServer = typeof options.startAdminServer === 'function' ? options.startAdminServer : null

  const workerControls = { startWorker: null, restartWorker: null, refreshWorkerCode: null }
  let qcbyScheduler = null
  const runtimeState = createRuntimeState({
    store,
    operationKeys: OPERATION_KEYS,
  })
  const {
    workers,
    globalLogs: GLOBAL_LOGS,
    accountLogs: ACCOUNT_LOGS,
    runtimeEvents,
    nextConfigRevision,
    buildConfigSnapshotForAccount,
    log,
    addAccountLog,
    normalizeStatusForPanel,
    buildDefaultStatus,
    filterLogs,
  } = runtimeState

  const reloginReminder = createReloginReminderService({
    store,
    miniProgramLoginSession: MiniProgramLoginSession,
    sendPushooMessage,
    log,
    addAccountLog,
    getAccounts: store.getAccounts,
    addOrUpdateAccount: store.addOrUpdateAccount,
    resolveWorkerControls: () => workerControls,
  })

  const {
    getOfflineAutoDeleteMs,
    triggerOfflineReminder,
  } = reloginReminder

  // 防封号(低调)模式实例(在 worker-manager 之后初始化, 用 let 以支持回调里安全引用)
  let stealthMode = null

  const { startWorker, stopWorker, restartWorker, callWorkerApi, refreshWorkerCode, managerScheduler, isWorkerRunning } = createWorkerManager({
    fork,
    WorkerThread: Worker,
    runtimeMode,
    processRef,
    mainEntryPath,
    workerScriptPath,
    workers,
    globalLogs: GLOBAL_LOGS,
    log,
    addAccountLog,
    normalizeStatusForPanel,
    buildConfigSnapshotForAccount,
    getOfflineAutoDeleteMs,
    triggerOfflineReminder,
    addOrUpdateAccount: store.addOrUpdateAccount,
    deleteAccount: store.deleteAccount,
    getAccounts: store.getAccounts,
    onStatusSync: (accountId, status, accountName) => {
      runtimeEvents.emit('status', { accountId, status, accountName })
      if (onStatusSync) onStatusSync(accountId, status, accountName)
    },
    onWorkerLog: (entry, accountId, accountName) => {
      runtimeEvents.emit('worker_log', { entry, accountId, accountName })
      if (onLog) onLog(entry, accountId, accountName)
    },
    onWorkerStarted: (accountId) => {
      if (stealthMode) stealthMode.onAccountStarted(accountId)
    },
    onWorkerStopped: (accountId, options) => {
      if (stealthMode) stealthMode.onAccountStopped(accountId, options || {})
    },
  })

  // 防封号(低调)模式: 在线一段时间 → 离线一段时间, 并按作物成熟时间提前上线
  stealthMode = createStealthMode({
    scheduler: managerScheduler,
    startWorker,
    stopWorker,
    callWorkerApi,
    // 注意: store.getAccounts() 返回的是 { accounts: [...], nextId } 而不是数组
    findAccountByAnyRef: (ref) => {
      try {
        const data = store.getAccounts() || {}
        const list = Array.isArray(data) ? data : (data.accounts || [])
        const target = String(ref || '')
        if (!target) return null
        return list.find(a => String(a.id) === target || String(a.name) === target || String(a.uin) === target) || null
      } catch { return null }
    },
    isWorkerRunning,
    listAccounts: () => {
      try {
        const data = store.getAccounts() || {}
        return Array.isArray(data) ? data : (data.accounts || [])
      } catch { return [] }
    },
    // 上线前按需取新 code(防"code已过期"); qcbyScheduler 在 start() 里才创建, 这里晚绑定
    refreshCode: (accountId) => {
      try {
        if (qcbyScheduler && typeof qcbyScheduler.fetchCodeOnly === 'function') {
          return qcbyScheduler.fetchCodeOnly(accountId)
        }
      } catch { /* 忽略 */ }
      return Promise.resolve({ ok: false, reason: 'qcby_unavailable' })
    },
    addAccountLog,
    // 透传 meta(含 accountId/accountName), 保证日志能归属到账号并出现在运行日志里
    log: (msg, meta) => log('系统', msg, { module: 'system', event: '防封号', ...(meta || {}) }),
  })
  stealthMode.start()
  // 重启自恢复: 已开启防封号的账号自动回到上下线循环(在跑的进入计时, 没跑的错峰自动上线)
  try {
    const recovered = stealthMode.bootstrap()
    if (recovered > 0) log('系统', `防封号: 后台启动, 已恢复 ${recovered} 个账号的上下线循环`, { module: 'system', event: '防封号' })
  } catch { /* 忽略 */ }
  workerControls.startWorker = startWorker
  workerControls.restartWorker = restartWorker
  workerControls.refreshWorkerCode = refreshWorkerCode

  const dataProvider = createDataProvider({
    stealthMode,
    workers,
    globalLogs: GLOBAL_LOGS,
    accountLogs: ACCOUNT_LOGS,
    store,
    getAccounts: store.getAccounts,
    callWorkerApi,
    buildDefaultStatus,
    normalizeStatusForPanel,
    filterLogs,
    addAccountLog,
    nextConfigRevision,
    broadcastConfigToWorkers,
    startWorker,
    stopWorker,
    restartWorker,
    refreshWorkerCode,
  })

  // 暴露 qcby 取码调度器热重载能力，供管理面板保存配置后立即生效（免重启）
  dataProvider.reloadQcbyScheduler = reloadQcbyScheduler
  dataProvider.refreshQcbyAccount = refreshQcbyAccount

  runtimeEvents.on('log', (entry) => {
    if (onLog) onLog(entry, entry && entry.accountId ? entry.accountId : '', entry && entry.accountName ? entry.accountName : '')
  })
  runtimeEvents.on('account_log', (entry) => {
    if (onAccountLog) onAccountLog(entry)
  })

  function broadcastConfigToWorkers(targetAccountId = '') {
    const targetId = String(targetAccountId || '').trim()
    for (const [accId, worker] of Object.entries(workers)) {
      if (targetId && String(accId) !== targetId) continue
      const snapshot = buildConfigSnapshotForAccount(accId)
      try {
        worker.process.send({ type: 'config_sync', config: snapshot })
      }
      catch {
        // ignore IPC failures for exited workers
      }
    }
  }

  // 系统配置(serverUrl / clientVersion / platform / os)下发给 worker:
  // ⚠ 2026-12-08: worker 是独立进程, 只靠 fork 时的 env + 自己的 CONFIG 默认值,
  //   面板改 clientVersion 只改了主进程 → worker 一直用 1.17.0.4_20261117 登录,
  //   于是"版本跟进"警告永远刷、点了更新也不消。
  function broadcastSystemConfigToWorkers() {
    const cfg = (typeof store.getSystemConfig === 'function' ? store.getSystemConfig() : null) || {}
    for (const [, worker] of Object.entries(workers)) {
      try {
        worker.process.send({ type: 'system_config_sync', config: cfg })
      }
      catch {
        // worker 已退出, 忽略
      }
    }
  }

  function startAllAccounts() {
    const accounts = (store.getAccounts().accounts || [])
    if (accounts.length > 0) {
      log('系统', `发现 ${accounts.length} 个账号，正在启动...`)
      accounts.forEach(acc => startWorker(acc))
    }
    else {
      log('系统', '未发现账号，请访问管理面板添加账号')
    }
  }

  async function start(options = {}) {
    const shouldStartAdminServer = options.startAdminServer !== false
    const shouldAutoStartAccounts = options.autoStartAccounts !== false

    // 启动时加载已保存的系统配置
    const savedSystemConfig = store.getSystemConfig()
    if (savedSystemConfig) {
      updateRuntimeConfig(savedSystemConfig)
      log('系统', `已加载系统配置: serverUrl=${savedSystemConfig.serverUrl}, clientVersion=${savedSystemConfig.clientVersion}, platform=${savedSystemConfig.platform}`)
    }

    if (shouldStartAdminServer && startAdminServer) {
      startAdminServer(dataProvider)
    }

    // 启动 qcby 自动取 code 调度器（通过 qcby-vxcode API 周期性获取农场 code）
    try {
      const qcbyConfig = loadQcbyCodeConfig()
      if (qcbyConfig.fileCreated) {
        log('系统', `已生成 qcby 取码配置示例: ${qcbyConfig.configFile}（填好后将 enabled 改为 true 并重启）`)
      }
      qcbyScheduler = createQcbyCodeScheduler({
        config: qcbyConfig,
        refreshAccountCode: dataProvider.refreshAccountCode,
        saveAccountCode: (accountId, code) => store.addOrUpdateAccount({ id: accountId, code }),
        log,
      })
      qcbyScheduler.start()
    } catch (err) {
      log('系统', `qcby 取码调度器启动失败: ${  err && err.message ? err.message : String(err)}`)
    }

    if (shouldAutoStartAccounts) {
      startAllAccounts()
    }
  }

  function stopAllAccounts() {
    if (qcbyScheduler) qcbyScheduler.stop()
    for (const accountId of Object.keys(workers)) {
      stopWorker(accountId)
    }
  }

  // 重新加载 qcby 取码配置并重建调度器（停旧 → 读盘 → 重建 → 启动），实现免重启热更新
  function reloadQcbyScheduler(options = {}) {
    try {
      if (qcbyScheduler) qcbyScheduler.stop()
      const qcbyConfig = loadQcbyCodeConfig()
      const triggerStartupRefresh = options.triggerStartupRefresh !== false
      qcbyScheduler = createQcbyCodeScheduler({
        config: triggerStartupRefresh ? qcbyConfig : { ...qcbyConfig, runOnStart: false },
        refreshAccountCode: dataProvider.refreshAccountCode,
        saveAccountCode: (accountId, code) => store.addOrUpdateAccount({ id: accountId, code }),
        log,
      })
      const started = qcbyScheduler.start()
      log('系统', `qcby 取码配置已热重载（启用=${qcbyConfig.enabled}，账号=${qcbyConfig.accounts.length}，运行=${started}）`)
      return {
        ok: true,
        started,
        enabled: qcbyConfig.enabled,
        accounts: qcbyConfig.accounts.length,
        triggerStartupRefresh,
      }
    } catch (err) {
      const reason = err && err.message ? err.message : String(err)
      log('系统', `qcby 取码调度器热重载失败: ${  reason}`)
      return { ok: false, reason }
    }
  }

  function refreshQcbyAccount(accountId) {
    try {
      if (!qcbyScheduler || typeof qcbyScheduler.refreshAccount !== 'function') {
        return Promise.resolve({ ok: false, reason: 'scheduler_unavailable' })
      }
      return qcbyScheduler.refreshAccount(accountId)
    } catch (err) {
      return Promise.resolve({ ok: false, reason: err && err.message ? err.message : String(err) })
    }
  }

  return {
    store,
    runtimeEvents,
    workers,
    dataProvider,
    start,
    startAllAccounts,
    stopAllAccounts,
    broadcastConfigToWorkers,
    broadcastSystemConfigToWorkers,
    startWorker,
    stopWorker,
    restartWorker,
    callWorkerApi,
    refreshWorkerCode,
    reloadQcbyScheduler,
    refreshQcbyAccount,
    log,
    addAccountLog,
  }
}

module.exports = {
  createRuntimeEngine,
}
