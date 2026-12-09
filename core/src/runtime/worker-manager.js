const { createScheduler } = require('../services/scheduler');

function createWorkerManager(options) {
    const {
        fork,
        WorkerThread,
        runtimeMode = 'thread',
        processRef,
        mainEntryPath,
        workerScriptPath,
        workers,
        globalLogs,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildConfigSnapshotForAccount,
        getOfflineAutoDeleteMs,
        triggerOfflineReminder,
        addOrUpdateAccount,
        deleteAccount,
        getAccounts,
        onStatusSync,
        onWorkerLog,
        onWorkerStarted,
        onWorkerStopped,
    } = options;
    const managerScheduler = createScheduler('worker_manager');
    const useThreadRuntime = runtimeMode === 'thread' && !processRef.pkg && typeof WorkerThread === 'function';

    function createThreadWorker(account, options) {
        const worker = new WorkerThread(workerScriptPath, {
            workerData: {
                accountId: String(account.id || ''),
                channel: 'thread',
                startupMode: (options && options.codeRefresh) ? 'code_refresh' : 'start',
            },
        });
        // 与 child_process 保持同形接口
        worker.send = (payload) => worker.postMessage(payload);
        worker.kill = () => worker.terminate();
        return worker;
    }

    function createForkWorker(account, options) {
        if (processRef.pkg) {
            // 打包后也走 fork + execPath，确保 IPC 通道可用
            return fork(mainEntryPath, [], {
                execPath: processRef.execPath,
                stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
                env: { ...processRef.env, FARM_WORKER: '1', FARM_ACCOUNT_ID: String(account.id || ''), FARM_STARTUP_MODE: (options && options.codeRefresh) ? 'code_refresh' : 'start' },
            });
        }
        return fork(workerScriptPath, [], {
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            env: { ...processRef.env, FARM_ACCOUNT_ID: String(account.id || ''), FARM_STARTUP_MODE: (options && options.codeRefresh) ? 'code_refresh' : 'start' },
        });
    }

    // 供外部(如防封号模式)复用的调度器
    const managerSchedulerRef = managerScheduler;

    function createWorkerProcess(account, options) {
        if (useThreadRuntime) return createThreadWorker(account, options);
        return createForkWorker(account, options);
    }

    function startWorker(account, options = {}) {
        if (!account || !account.id) return false;
        if (workers[account.id]) return false; // 已运行

        if (!(options && options.codeRefresh)) log('系统', `正在启动账号: ${account.name}`, { accountId: String(account.id), accountName: account.name });

        let child = null;
        try {
            child = createWorkerProcess(account, options);
        } catch (err) {
            const reason = err && err.message ? err.message : String(err || 'unknown error');
            log('错误', `账号 ${account.name} 启动失败: ${reason}`, { accountId: String(account.id), accountName: account.name });
            addAccountLog('start_failed', `账号 ${account.name} 启动失败`, account.id, account.name, { reason });
            return false;
        }

        if (typeof onWorkerStarted === 'function') {
            try { onWorkerStarted(String(account.id)); } catch { /* 忽略 */ }
        }

        workers[account.id] = {
            process: child,
            status: null, // 最新状态快照
            logs: [],
            requests: new Map(), // pending API requests
            reqId: 1,
            startedAt: Number(options.startedAt) > 0 ? Number(options.startedAt) : Date.now(),
            name: account.name,
            username: account.username || '', // 保存用户名用于下线提醒
            nick: account.nick || '',
            uin: account.uin || account.qq || '',
            keepRunningOnKickout: !!account.keepRunningOnKickout,
            stopping: false,
            disconnectedSince: 0,
            autoDeleteTriggered: false,
            wsError: null,
        };

        // 发送启动指令
        child.send({
            type: 'start',
            config: {
                code: account.code,
                platform: account.platform,
                keepRunningOnKickout: !!account.keepRunningOnKickout,
            },
        });
        child.send({ type: 'config_sync', config: buildConfigSnapshotForAccount(account.id) });

        // 监听消息
        child.on('message', (msg) => {
            handleWorkerMessage(account.id, msg);
        });

        child.on('error', (err) => {
            log('系统', `账号 ${account.name} 子进程启动失败: ${err && err.message ? err.message : err}`, { accountId: String(account.id), accountName: account.name });
        });

        child.on('exit', (code, signal) => {
            const current = workers[account.id];
            const displayName = (current && current.name) || account.name;
            if (!(options && options.codeRefresh)) log('系统', `账号 ${displayName} 进程退出 (code=${code}, signal=${signal || 'none'})`, {
                accountId: String(account.id),
                accountName: displayName,
                runtimeMode: useThreadRuntime ? 'thread' : 'fork',
            });

            // 账号日志里补一条"为什么停止"(防封号/手动停止会带原因; 否则记录退出码)
            if (typeof addAccountLog === 'function') {
                try {
                    const stoppedReason = (current && current.stopReason) || '';
                    // stopWorker 已把带原因的日志写过了, 这里不重复
                    if (stoppedReason) return;
                    const text = (current && current.stopping)
                        ? '账号已停止'
                        : `账号进程退出 (code=${code}, signal=${signal || 'none'})`;
                    addAccountLog('stopped', text, String(account.id), displayName, {
                        reason: 'process_exit',
                        code,
                        signal: signal || '',
                        byStealth: stoppedReason ? /防封号/.test(stoppedReason) : false,
                    });
                } catch { /* 忽略 */ }
            }

            managerScheduler.clear(`force_kill_${account.id}`);
            managerScheduler.clear(`restart_fallback_${account.id}`);

            if (current && current.requests && current.requests.size > 0) {
                for (const [reqId, req] of current.requests.entries()) {
                    managerScheduler.clear(`api_timeout_${account.id}_${reqId}`);
                    try {
                        req.reject(new Error('Worker exited'));
                    } catch {}
                }
                current.requests.clear();
            }

            if (current && current.process === child) {
                delete workers[account.id];
            }
        });
        return true;
    }

    function stopWorker(accountId, options2 = {}) {
        const worker = workers[accountId];
        if (!worker) return;

        const proc = worker.process;
        const reason = String((options2 && options2.reason) || '').trim();
        const byStealth = !!(options2 && options2.byStealth);
        worker.stopping = true;
        worker.stopReason = reason;
        // 把"为什么停止"写进该账号的运行日志(同时进全局日志流与账号日志流)
        if (reason) {
            try {
                log('系统', `账号 ${worker.name || accountId} 已停止: ${reason}`, {
                    accountId: String(accountId),
                    accountName: worker.name || '',
                    module: 'system',
                    event: '停止',
                    reason: 'stopped',
                });
            } catch { /* 忽略 */ }
            if (typeof addAccountLog === 'function') {
                try {
                    addAccountLog('stopped', reason, String(accountId), worker.name || '', { reason, byStealth });
                } catch { /* 忽略 */ }
            }
        }
        if (typeof onWorkerStopped === 'function') {
            try { onWorkerStopped(String(accountId), { reason, byStealth }); } catch { /* 忽略 */ }
        }
        worker.process.send({ type: 'stop' });
        // process.kill will happen in 'exit' handler, or we can force it
        managerScheduler.setTimeoutTask(`force_kill_${accountId}`, 1000, () => {
            const current = workers[accountId];
            if (current && current.process === proc) {
                current.process.kill();
                delete workers[accountId];
            }
        });
    }

    function restartWorker(account, options = {}) {
        if (!account) return;
        const accountId = account.id;
        const worker = workers[accountId];
        if (!worker) return startWorker(account);
        const proc = worker.process;
        const preservedStartedAt = options && options.preserveStartedAt ? worker.startedAt : 0;
        let started = false;
        const startOnce = () => {
            if (started) return;
            started = true;
            managerScheduler.clear(`restart_fallback_${accountId}`);
            const current = workers[accountId];
            if (!current) return startWorker(account, { startedAt: preservedStartedAt, codeRefresh: !!(options && options.codeRefresh) });
            if (current.process !== proc) return;
            delete workers[accountId];
            startWorker(account, { startedAt: preservedStartedAt, codeRefresh: !!(options && options.codeRefresh) });
        };
        const killIfStale = () => {
            const current = workers[accountId];
            if (!current || current.process !== proc) return false;
            try {
                current.process.kill();
            } catch {}
            delete workers[accountId];
            return true;
        };
        if (typeof proc.exitCode === 'number' || proc.signalCode) {
            return startOnce();
        }
        proc.once('exit', startOnce);
        stopWorker(accountId);
        managerScheduler.setTimeoutTask(`restart_fallback_${accountId}`, 1500, () => {
            if (started) return;
            killIfStale();
            startOnce();
        });
    }

    function handleWorkerMessage(accountId, msg) {
        const worker = workers[accountId];
        if (!worker) return;

        if (msg.type === 'status_sync') {
            // 合并状态
            const status = normalizeStatusForPanel(msg.data, accountId, worker.name);
            status.instanceStartedAt = worker.startedAt;
            status.uptime = Math.max(0, Math.floor((Date.now() - worker.startedAt) / 1000));
            worker.status = status;
            if (typeof onStatusSync === 'function') {
                onStatusSync(accountId, worker.status, worker.name);
            }

            // 尝试更新昵称到 store
            if (msg.data && msg.data.status && msg.data.status.name) {
                const newNick = String(msg.data.status.name).trim();
                // 忽略无效昵称
                if (newNick && newNick !== '未知' && newNick !== '未登录') {
                    // 避免频繁写入，只在内存中无昵称或不一致时更新
                    if (worker.nick !== newNick) {
                        const oldNick = worker.nick;
                        worker.nick = newNick;
                        addOrUpdateAccount({
                            id: accountId,
                            nick: newNick,
                        });
                        // 仅在首次同步或名称变更时记录日志
                        if (oldNick !== newNick) {
                            log('系统', `已同步账号昵称: ${oldNick || 'None'} -> ${newNick}`, { accountId, accountName: worker.name });
                        }
                    }
                }
            }

            // 登录成功后，将 uin (QQ 号) 同步到 store
            const isConnected = !!(msg.data && msg.data.connection && msg.data.connection.connected);
            if (isConnected && msg.data && msg.data.status) {
                // 优先使用明确的 uin 字段，其次用 gid（可能不是 QQ 号）
                const gameUin = msg.data.status.uin || '';
                if (gameUin && String(gameUin).trim()) {
                    const currentUin = worker.uin || '';
                    if (currentUin !== String(gameUin)) {
                        worker.uin = String(gameUin);
                        addOrUpdateAccount({
                            id: accountId,
                            uin: String(gameUin),
                        });
                        if (!currentUin) {
                            log('系统', `已同步账号 QQ 号: ${gameUin}`, { accountId, accountName: worker.name });
                        }
                    }
                }
            }

            const connected = !!(msg.data && msg.data.connection && msg.data.connection.connected);
            if (connected) {
                worker.disconnectedSince = 0;
                worker.autoDeleteTriggered = false;
                worker.wsError = null;
            } else if (!worker.stopping) {
                const now = Date.now();
                if (!worker.disconnectedSince) worker.disconnectedSince = now;
                const offlineMs = now - worker.disconnectedSince;
                const autoDeleteMs = getOfflineAutoDeleteMs(worker.username);
                if (!worker.autoDeleteTriggered && offlineMs >= autoDeleteMs) {
                    worker.autoDeleteTriggered = true;
                    const offlineMin = Math.floor(offlineMs / 60000);
                    log('系统', `账号 ${worker.name} 持续离线 ${offlineMin} 分钟，自动删除账号信息`);
                    triggerOfflineReminder({
                        accountId,
                        accountName: worker.name,
                        username: worker.username,
                        reason: 'offline_timeout',
                        offlineMs,
                    });
                    addAccountLog(
                        'offline_delete',
                        `账号 ${worker.name} 持续离线 ${offlineMin} 分钟，已自动删除`,
                        accountId,
                        worker.name,
                        { reason: 'offline_timeout', offlineMs },
                    );
                    stopWorker(accountId);
                    try {
                        deleteAccount(accountId);
                    } catch (e) {
                        log('错误', `删除离线账号失败: ${e.message}`);
                    }
                }
            }
        } else if (msg.type === 'log') {
            // 保存日志
            const logEntry = {
                ...msg.data,
                accountId,
                accountName: worker.name,
                ts: Date.now(),
                meta: msg.data && msg.data.meta ? msg.data.meta : {},
            };
            logEntry._searchText = `${logEntry.msg || ''} ${logEntry.tag || ''} ${JSON.stringify(logEntry.meta || {})}`.toLowerCase();
            worker.logs.push(logEntry);
            if (worker.logs.length > 1000) worker.logs.shift();
            globalLogs.push(logEntry);
            if (globalLogs.length > 1000) globalLogs.shift();
            if (typeof onWorkerLog === 'function') {
                onWorkerLog(logEntry, accountId, worker.name);
            }
        } else if (msg.type === 'error') {
            log('错误', `账号[${accountId}]进程报错: ${msg.error}`, { accountId: String(accountId), accountName: worker.name });
        } else if (msg.type === 'ws_error') {
            const code = Number(msg.code) || 0;
            const message = msg.message || '';
            worker.wsError = { code, message, at: Date.now() };
            if (code === 400) {
                addAccountLog(
                    'ws_400',
                    `账号 ${worker.name} 登录失效，请更新 Code`,
                    accountId,
                    worker.name,
                );
            }
        } else if (msg.type === 'account_kicked') {
            const reason = msg.reason || '未知';
            const idleKickout = String(reason).includes('长时间未操作') || String(reason).includes('断开链接');
            const stopLabel = idleKickout ? '连接因长时间未操作断开' : '被踢下线';

            const latestAccounts = typeof getAccounts === 'function' ? getAccounts() : { accounts: [] };
            const latestAccount = latestAccounts && Array.isArray(latestAccounts.accounts)
                ? latestAccounts.accounts.find(a => String(a && a.id) === String(accountId))
                : null;
            const keepRunningOnKickout = !!((latestAccount && latestAccount.keepRunningOnKickout) || worker.keepRunningOnKickout);
            if (keepRunningOnKickout) {
                worker.keepRunningOnKickout = true;
                worker.wsError = { code: 400, message: String(reason || 'kickout'), at: Date.now(), waitingCodeRefresh: true };
                log('??', `?? ${worker.name} ${stopLabel}????????? Code ??`, { accountId: String(accountId), accountName: worker.name });
                addAccountLog('kickout_wait_code', `?? ${worker.name} ${stopLabel}????????? Code ??`, accountId, worker.name, { reason });
                return;
            }
            log('系统', `账号 ${worker.name} ${stopLabel}，已自动停止账号`, { accountId: String(accountId), accountName: worker.name });
            triggerOfflineReminder({
                accountId,
                accountName: worker.name,
                reason: `kickout:${reason}`,
                offlineMs: 0,
            });
            addAccountLog('kickout_stop', `账号 ${worker.name} ${stopLabel}，已自动停止`, accountId, worker.name, { reason });
            stopWorker(accountId);
        } else if (msg.type === 'api_response') {
            const { id, result, error } = msg;
            managerScheduler.clear(`api_timeout_${accountId}_${id}`);
            const req = worker.requests.get(id);
            if (req) {
                if (error) req.reject(new Error(error));
                else req.resolve(result);
                worker.requests.delete(id);
            }
        } else if (msg.type === 'friend_blacklist_add') {
            const gid = Number(msg.gid) || 0;
            if (gid > 0) {
                const { addFriendToBlacklist: addToBlacklist } = require('../models/store');
                addToBlacklist(accountId, gid);
                log('好友', `已将好友 ${msg.friendName || `GID:${gid}`} 加入黑名单`, {
                    accountId: String(accountId),
                    accountName: worker.name,
                    friendGid: gid,
                    friendName: msg.friendName,
                    reason: msg.reason,
                });
                // 同步配置到 worker 进程
                const worker_process = workers[accountId];
                if (worker_process && worker_process.process) {
                    worker_process.process.send({ type: 'config_sync', config: buildConfigSnapshotForAccount(accountId) });
                }
            }
        }
    }

    function callWorkerApi(accountId, method, ...args) {
        const worker = workers[accountId];
        if (!worker) return Promise.reject(new Error('账号未运行'));

        return new Promise((resolve, reject) => {
            const id = worker.reqId++;
            worker.requests.set(id, { resolve, reject });

            // 超时处理
            // claimAdGift 要等满 30+ 秒(对齐"看广告"时长), 放宽到 60s; refreshCode 45s
            // sellMaplePotato 要读背包 + 可能补好几刀(每刀 300ms 节流), 给 60s
            // redeemGiftCodes 逐个兑码, 码之间隔 9~14s(对齐官方客户端, 更快会撞 1048006 限流),
            // 一次最多 10 个 → 最坏 ~140s, 给 300s
        const timeoutMs = method === 'refreshCode' ? 45000
            : (method === 'claimAdGift' ? 60000
                : (method === 'reportMapleShare' ? 30000
                    : (method === 'sellMaplePotato' ? 60000
                        : (method === 'redeemGiftCodes' ? 300000
                            // runRefreshShop: 最多 3 轮 × 4 格(每格间隔 1~3s) + 广告阶梯等待(最长 32s)
                            : (method === 'runRefreshShop' ? 180000
                                // 图鉴计划: 要拉图鉴(1~2 次 RPC) + 商店 + 背包, 10s 不够
                                : (method === 'getIllustratedPlan' ? 45000
                                    // runIllustratedPlan: 再叠加 买 1 颗 + 种 1 块
                                    : (method === 'runIllustratedPlan' ? 90000
                                        : (method === 'syncIllustratedPlan' ? 45000
                                        // 牧场图鉴计划: 拉图鉴(101)+幼崽商店+重量分+牧场详情+背包, 45s 不够
                                        : (method === 'getRanchPlan' ? 60000
                                            : (method === 'runRanchPlan' ? 90000
                                                : (method === 'syncRanchPlan' ? 45000 : 10000)))))))))));
            managerScheduler.setTimeoutTask(`api_timeout_${accountId}_${id}`, timeoutMs, () => {
                if (worker.requests.has(id)) {
                    worker.requests.delete(id);
                    reject(new Error('API Timeout'));
                }
            });

            worker.process.send({ type: 'api_call', id, method, args });
        });
    }

    async function refreshWorkerCode(accountId, code) {
        const worker = workers[accountId];
        if (!worker) return { ok: false, reason: 'account_not_running' };
        await callWorkerApi(accountId, 'refreshCode', code);
        return { ok: true };
    }

    /** 该账号的 worker 进程当前是否在运行 */
    function isWorkerRunning(accountId) {
        const worker = workers[accountId];
        return !!(worker && worker.process && !worker.stopping);
    }

    return {
        startWorker,
        managerScheduler: managerSchedulerRef,
        stopWorker,
        restartWorker,
        callWorkerApi,
        refreshWorkerCode,
        isWorkerRunning,
    };
}

module.exports = {
    createWorkerManager,
};
