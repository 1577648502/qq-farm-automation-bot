const crypto = require('node:crypto');
/**
 * 管理面板 HTTP 服务
 * 改写为接收 DataProvider 模式
 */

const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');
const express = require('express');
const { Server: SocketIOServer } = require('socket.io');
const { version } = require('../../package.json');
const { CONFIG, updateRuntimeConfig, getRuntimeConfig, getDefaultSystemConfig } = require('../config/config');
const { getVersionState, resolveVersionSuggestion } = require('../utils/client-version');
const { getLandTypeOptions, getLandLevelLabels } = require('../config/land-types');
const { getLevelExpProgress } = require('../config/gameConfig');
const { getResourcePath, getDataDir } = require('../config/runtime-paths');
const store = require('../models/store');
const backup = require('../services/backup');
const protocolCatalog = require('../runtime/protocol-catalog');
const { addOrUpdateAccount, deleteAccount } = store;
const { findAccountByRef, normalizeAccountRef, resolveAccountId } = require('../services/account-resolver');
const { createModuleLogger } = require('../services/logger');
const { getSchedulerRegistrySnapshot } = require('../services/scheduler');
const userStore = require('../models/user-store');
const { readQcbyCodeConfigForUI, saveQcbyCodeConfig } = require('../services/qcby-code-config');

const adminLogger = createModuleLogger('admin');

let app = null;
let server = null;
let provider = null; // DataProvider
let io = null;

function emitRealtimeStatus(accountId, status) {
    if (!io) return;
    const id = String(accountId || '').trim();
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    io.to(`account:${id}`).emit('status:update', { accountId: id, status });
}

function emitRealtimeLog(entry) {
    if (!io) return;
    const payload = (entry && typeof entry === 'object') ? entry : {};
    const id = String(payload.accountId || '').trim();

    // 如果没有指定账号ID，不推送给任何人（防止数据泄露）
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    io.to(`account:${id}`).emit('log:new', payload);
}

function emitRealtimeAccountLog(entry) {
    if (!io) return;
    const payload = (entry && typeof entry === 'object') ? entry : {};
    const id = String(payload.accountId || '').trim();

    // 如果没有指定账号ID，不推送给任何人（防止数据泄露）
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    io.to(`account:${id}`).emit('account-log:new', payload);
}

function startAdminServer(dataProvider) {
    if (app) return;
    provider = dataProvider;

    app = express();
    app.set('trust proxy', true);
    app.use(express.json());

    function getClientIp(req) {
        const cfIp = req.headers['cf-connecting-ip'];
        if (cfIp) return cfIp.trim();
        
        const xRealIp = req.headers['x-real-ip'];
        if (xRealIp) return xRealIp.trim();
        
        const xForwardedFor = req.headers['x-forwarded-for'];
        if (xForwardedFor) {
            const ips = xForwardedFor.split(',').map(ip => ip.trim()).filter(Boolean);
            if (ips.length > 0) return ips[0];
        }
        
        if (req.ip && req.ip !== '::1' && req.ip !== '::ffff:127.0.0.1') {
            return req.ip;
        }
        
        const remoteAddr = req.connection?.remoteAddress || req.socket?.remoteAddress;
        if (remoteAddr) {
            if (remoteAddr.startsWith('::ffff:')) {
                return remoteAddr.substring(7);
            }
            return remoteAddr;
        }
        
        return 'unknown';
    }

    const tokens = new Set();

    // ===== token 持久化: 容器重启不掉线 =====
    // tokens.json 存 {token: {username, issuedAt}}, 重启后按 username 从 userStore 找回用户对象。
    // 7 天过期; 封禁/过期用户恢复时会被下面的封禁/过期检查自然踢掉。
    const TOKENS_FILE = require('../config/runtime-paths').getDataFile('tokens.json');
    const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
    let tokenPersistTimer = null;
    function saveTokens() {
        try {
            const out = {};
            for (const t of tokens) {
                const u = tokenUserMap.get(t);
                out[t] = { username: u ? u.username : '', issuedAt: u ? (u._issuedAt || Date.now()) : Date.now() };
            }
            fs.writeFileSync(TOKENS_FILE, JSON.stringify(out, null, 2), 'utf8');
        } catch (e) { adminLogger.warn('token 持久化失败', { error: e.message }); }
    }
    function scheduleSaveTokens() {
        if (tokenPersistTimer) return;
        tokenPersistTimer = setTimeout(() => { tokenPersistTimer = null; saveTokens(); }, 500);
    }
    function restoreTokens() {
        try {
            if (!fs.existsSync(TOKENS_FILE)) return;
            const saved = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
            const now = Date.now();
            for (const [t, info] of Object.entries(saved)) {
                if (!info || !info.username || (now - (info.issuedAt || 0)) > TOKEN_TTL_MS) continue;
                const user = userStore.findUserByUsername(info.username);
                if (!user) continue;
                tokens.add(t);
                user._issuedAt = info.issuedAt;
                tokenUserMap.set(t, user);
            }
            if (tokens.size) adminLogger.info('token 恢复', { count: tokens.size });
        } catch (e) { adminLogger.warn('token 恢复失败', { error: e.message }); }
    }
    const issueToken = () => crypto.randomBytes(24).toString('hex');
    const authRequired = (req, res, next) => {
        const token = req.headers['x-admin-token'];
        if (!token || !tokens.has(token)) {
            return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
        req.adminToken = token;
        req.currentUser = tokenUserMap.get(token);

        // 管理员不检查封禁和过期
        if (req.currentUser && req.currentUser.role !== 'admin') {
            // 检查用户状态（每次请求都检查）
            if (req.currentUser.card) {
                // 检查是否被封禁
                if (req.currentUser.card.enabled === false) {
                    console.log('[请求拒绝] 用户已被封禁:', req.currentUser.username);
                    tokens.delete(token);
                    scheduleSaveTokens();
                    tokenUserMap.delete(token);
                    return res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员' });
                }

                // 检查是否过期
                if (req.currentUser.card.expiresAt) {
                    const now = Date.now();
                    if (req.currentUser.card.expiresAt < now) {
                        console.log('[请求拒绝] 用户已过期:', req.currentUser.username);
                        tokens.delete(token);
                    scheduleSaveTokens();
                        tokenUserMap.delete(token);
                        return res.status(403).json({ ok: false, error: '账号已过期，请续费后重新登录' });
                    }
                }
            }
        }

        next();
    };

    app.use((req, res, next) => {
        const allowedOrigins = CONFIG.ALLOWED_ORIGINS || ['http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173'];
        const origin = req.headers.origin;
        
        if (origin && allowedOrigins.includes(origin)) {
            res.header('Access-Control-Allow-Origin', origin);
        } else if (!origin) {
            res.header('Access-Control-Allow-Origin', '*');
        }
        
        res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS, PUT');
        res.header('Access-Control-Allow-Headers', 'Content-Type, x-account-id, x-admin-token');
        res.header('Access-Control-Allow-Credentials', 'true');
        res.header('Access-Control-Max-Age', '86400');
        
        if (req.method === 'OPTIONS') return res.sendStatus(200);
        next();
    });

    // 接口响应禁止浏览器缓存: 否则切换菜单/多次请求同一接口时可能拿到缓存的旧数据(表现为"页面不刷新")
    app.use('/api', (req, res, next) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        next();
    });

    const webDist = path.join(__dirname, '../../../web/dist');
    if (fs.existsSync(webDist)) {
        app.use(express.static(webDist));
    } else {
        adminLogger.warn('web build not found', { webDist });
        app.get('/', (req, res) => res.send('web build not found. Please build the web project.'));
    }
    // 先内置目录, 再 data/gameConfig(同步游戏配置下载的新图): express.static 找不到文件会自动 next()
    app.use('/game-config', express.static(getResourcePath('gameConfig')));
    app.use('/game-config', express.static(path.join(getDataDir(), 'gameConfig')));

    // Token 到用户映射（用于用户系统）
    const tokenUserMap = new Map();
    restoreTokens();

    // 检查用户是否有权访问（管理员或普通用户）
    const checkUserAccess = (req, res, next) => {
        const token = req.headers['x-admin-token'];
        if (!token || !tokens.has(token)) {
            return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
        req.adminToken = token;
        req.currentUser = tokenUserMap.get(token);

        // 管理员不检查封禁和过期
        if (req.currentUser && req.currentUser.role !== 'admin') {
            // 检查用户状态（每次请求都检查）
            if (req.currentUser.card) {
                // 检查是否被封禁
                if (req.currentUser.card.enabled === false) {
                    console.log('[请求拒绝] 用户已被封禁:', req.currentUser.username);
                    tokens.delete(token);
                    scheduleSaveTokens();
                    tokenUserMap.delete(token);
                    return res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员' });
                }

                // 检查是否过期
                if (req.currentUser.card.expiresAt) {
                    const now = Date.now();
                    if (req.currentUser.card.expiresAt < now) {
                        console.log('[请求拒绝] 用户已过期:', req.currentUser.username);
                        tokens.delete(token);
                    scheduleSaveTokens();
                        tokenUserMap.delete(token);
                        return res.status(403).json({ ok: false, error: '账号已过期，请续费后重新登录' });
                    }
                }
            }
        }

        next();
    };

    // 定期清理过期用户（每5分钟检查一次）
    const cleanupExpiredUsers = () => {
        const now = Date.now();
        const usersToCleanup = [];

        for (const [token, user] of tokenUserMap.entries()) {
            if (user.role === 'admin') continue; // 管理员不检查

            // 检查是否被封禁
            if (user.card && user.card.enabled === false) {
                console.log(`[自动检查] 用户 ${user.username} 已被封禁，执行清理...`);
                usersToCleanup.push({ token, username: user.username, reason: 'banned' });
                continue;
            }

            // 检查是否过期
            if (user.card && user.card.expiresAt && user.card.expiresAt < now) {
                console.log(`[自动检查] 用户 ${user.username} 已过期，执行清理...`);
                usersToCleanup.push({ token, username: user.username, reason: 'expired' });
            }
        }

        for (const { token, username, reason } of usersToCleanup) {
            tokens.delete(token);
                    scheduleSaveTokens();
            tokenUserMap.delete(token);
            // 断开相关 socket 连接
            if (io) {
                for (const socket of io.sockets.sockets.values()) {
                    if (String(socket.data.adminToken || '') === String(token)) {
                        socket.disconnect(true);
                    }
                }
            }
            console.log(`[自动清理] 用户 ${username} 已${reason === 'banned' ? '被封禁' : '过期'}，已强制下线`);
        }
    };

    // 启动定期清理
    setInterval(cleanupExpiredUsers, 5 * 60 * 1000); // 每5分钟检查一次

    // 登录与鉴权
    app.post('/api/login', (req, res) => {
        const { username, password } = req.body || {};
        const clientIp = getClientIp(req);
        const userAgent = req.headers['user-agent'] || 'unknown';

        if (username && password) {
            const user = userStore.validateUser(username, password, clientIp);
            
            if (user && user.error) {
                const statusCode = user.error === 'rate_limit' ? 429 : 
                                   user.error === 'locked' ? 423 : 401;
                
                adminLogger.warn('登录失败', { 
                    username, 
                    error: user.error, 
                    ip: clientIp,
                    message: user.message 
                });

                userStore.addLoginLog({
                    event: 'login_failed',
                    username,
                    errorType: user.error,
                    ip: clientIp,
                    userAgent
                });
                
                return res.status(statusCode).json({ 
                    ok: false, 
                    error: user.message,
                    errorType: user.error,
                    remainingMs: user.remainingMs 
                });
            }
            
            if (!user) {
                adminLogger.warn('登录失败', { username, ip: clientIp, reason: 'invalid_credentials' });
                
                userStore.addLoginLog({
                    event: 'login_failed',
                    username,
                    errorType: 'invalid_credentials',
                    ip: clientIp,
                    userAgent
                });
                
                return res.status(401).json({ ok: false, error: '用户名或密码错误' });
            }

            adminLogger.info('登录检查', { username, role: user.role, cardInfo: user.card ? 'exists' : 'none' });

            if (user.role !== 'admin') {
                if (user.card && user.card.enabled === false) {
                    adminLogger.warn('登录拒绝', { username, reason: 'banned' });
                    return res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员' });
                }

                if (user.card && user.card.expiresAt) {
                    const now = Date.now();
                    if (user.card.expiresAt < now) {
                        adminLogger.warn('登录拒绝', { username, reason: 'expired' });
                        return res.status(403).json({ ok: false, error: '账号已过期，请续费后重新登录' });
                    }
                }
            }

            const token = issueToken();
            user._issuedAt = Date.now();
            tokens.add(token);
            tokenUserMap.set(token, user);
            scheduleSaveTokens();
            
            adminLogger.info('登录成功', { username, role: user.role, ip: clientIp });

            userStore.addLoginLog({
                event: 'login_success',
                username,
                errorType: null,
                ip: clientIp,
                userAgent
            });
            
            return res.json({ 
                ok: true, 
                data: { 
                    token, 
                    role: user.role, 
                    card: user.card, 
                    accountLimit: user.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT || 2,
                    user: { username: user.username },
                    mustChangePassword: user.mustChangePassword || false
                } 
            });
        }

        return res.status(401).json({ ok: false, error: '请输入用户名和密码' });
    });

    // 注册接口
    app.post('/api/register', (req, res) => {
        const { username, password, cardCode } = req.body || {};
        if (!username || !password || !cardCode) {
            return res.status(400).json({ ok: false, error: '请填写完整信息' });
        }
        const result = userStore.registerUser(username, password, cardCode);
        if (!result.ok) {
            return res.status(400).json(result);
        }
        res.json({ ok: true, data: result.user });
    });

    // 获取登录日志（管理员）
    app.get('/api/admin/login-logs', authRequired, (req, res) => {
        if (!req.currentUser || req.currentUser.role !== 'admin') {
            return res.status(403).json({ ok: false, error: '无权限访问' });
        }
        
        const limit = Math.min(Math.max(Number.parseInt(req.query.limit) || 100, 1), 500);
        const offset = Math.max(Number.parseInt(req.query.offset) || 0, 0);
        
        const result = userStore.getLoginLogs(limit, offset);
        res.json({ ok: true, data: result });
    });

    // 清空登录日志（管理员）
    app.delete('/api/admin/login-logs', authRequired, (req, res) => {
        if (!req.currentUser || req.currentUser.role !== 'admin') {
            return res.status(403).json({ ok: false, error: '无权限访问' });
        }
        
        const result = userStore.clearLoginLogs();
        adminLogger.info('登录日志已清空', { admin: req.currentUser.username });
        res.json(result);
    });

    // 查询卡密信息接口（用于续费前预览）
    app.get('/api/card/info/:code', (req, res) => {
        try {
            const { code } = req.params;
            const cards = userStore.getAllCards();
            const card = cards.find(c => c.code === code);
            
            if (!card) {
                return res.status(404).json({ ok: false, error: '卡密不存在' });
            }
            
            if (!card.enabled) {
                return res.status(400).json({ ok: false, error: '卡密已被禁用' });
            }
            
            if (card.usedBy) {
                return res.status(400).json({ ok: false, error: '卡密已被使用' });
            }
            
            res.json({ 
                ok: true, 
                data: {
                    type: card.type || 'time',
                    days: card.days,
                    description: card.description
                }
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 用户续费接口
    app.post('/api/user/renew', checkUserAccess, (req, res) => {
        const { cardCode } = req.body || {};
        const username = req.currentUser?.username;

        if (!username) {
            return res.status(401).json({ ok: false, error: '未登录' });
        }

        if (!cardCode) {
            return res.status(400).json({ ok: false, error: '请提供卡密' });
        }

        const result = userStore.renewUser(username, cardCode);
        if (!result.ok) {
            return res.status(400).json(result);
        }

        // 更新 token 中的用户信息
        for (const [token, user] of tokenUserMap.entries()) {
            if (user.username === username) {
                user.card = result.card;
                user.accountLimit = result.accountLimit;
                tokenUserMap.set(token, user);
                break;
            }
        }

        res.json({ ok: true, data: { card: result.card, accountLimit: result.accountLimit, cardType: result.cardType } });
    });

    // 修改密码接口
    app.post('/api/user/change-password', checkUserAccess, (req, res) => {
        const { oldPassword, newPassword } = req.body || {};
        const username = req.currentUser?.username;

        if (!username) {
            return res.status(401).json({ ok: false, error: '未登录' });
        }

        if (!oldPassword || !newPassword) {
            return res.status(400).json({ ok: false, error: '请提供原密码和新密码' });
        }

        const result = userStore.changePassword(username, oldPassword, newPassword);
        res.json(result);
    });

app.use('/api', (req, res, next) => {
        // ⚠ /pet/ 之前被放行(免鉴权), 但这些接口内部用了 withAccount →
        //   checkAccountAccess 需要 req.currentUser, 放行后恒为 undefined → 全部 403
        //   (用户反馈"宠物页进去就报错"就是这个原因)。这里不放行, 走正常鉴权。
        if (req.path === '/login' || req.path === '/card-claim/status' || req.path === '/card-claim/claim' || req.path === '/activities/status' || req.path === '/game-version') return next();
        return authRequired(req, res, next);
    });

    // 管理员密码修改已移除，统一使用 /api/user/change-password 接口

    app.get('/api/ping', (req, res) => {
        res.json({ ok: true, data: { ok: true, uptime: process.uptime(), version } });
    });

    // 客户端版本 + 土地类型表。
    // 土地等级/名称映射只在后端 config/land-types.js 维护一份, 前端取这里的结果,
    // 不再自己抄一遍(2026-11 新增蓝晶土地时就因为前端漏改而显示空白)。
    app.get('/api/game-version', (req, res) => {
        const runtimeConfig = getRuntimeConfig();
        res.json({
            ok: true,
            clientVersion: runtimeConfig.clientVersion,
            // 施肥范围勾选项
            landTypes: getLandTypeOptions(),
            // 地块卡片用的"等级 → 名称"(含 1 级黄土地)
            landLevels: getLandLevelLabels(),
        });
    });

    app.get('/api/auth/validate', (req, res) => {
        res.json({ ok: true, data: { valid: true } });
    });

    // API: 调度任务快照（用于调度收敛排查）
    app.get('/api/scheduler', async (req, res) => {
        try {
            const id = getAccId(req);

            // 检查权限（如果指定了账号ID）
            if (id && !checkAccountAccess(req, id)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            if (provider && typeof provider.getSchedulerStatus === 'function') {
                const data = await provider.getSchedulerStatus(id);
                return res.json({ ok: true, data });
            }
            return res.json({ ok: true, data: { runtime: getSchedulerRegistrySnapshot(), worker: null, workerError: 'DataProvider does not support scheduler status' } });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    app.post('/api/logout', (req, res) => {
        const token = req.adminToken;
        if (token) {
            tokens.delete(token);
                    scheduleSaveTokens();
            tokenUserMap.delete(token);
            if (io) {
                for (const socket of io.sockets.sockets.values()) {
                    if (String(socket.data.adminToken || '') === String(token)) {
                        socket.disconnect(true);
                    }
                }
            }
        }
        res.json({ ok: true });
    });

    const getAccountList = (username = null) => {
        try {
            if (provider && typeof provider.getAccounts === 'function') {
                const data = provider.getAccounts();
                if (data && Array.isArray(data.accounts)) {
                    if (username) {
                        return data.accounts.filter(a => a.username === username);
                    }
                    return data.accounts;
                }
            }
        } catch {
            // ignore provider failures
        }
        const data = store.getAccounts ? store.getAccounts() : { accounts: [] };
        let accounts = Array.isArray(data.accounts) ? data.accounts : [];
        if (username) {
            accounts = accounts.filter(a => a.username === username);
        }
        return accounts;
    };

    // 检查用户是否有权访问指定账号
    const checkAccountAccess = (req, accountId) => {
        const currentUser = req.currentUser;
        if (!currentUser) return false;
        // 管理员可以访问所有账号
        if (currentUser.role === 'admin') return true;
        // 普通用户只能访问自己的账号
        const accounts = getAccountList();
        const account = accounts.find(a => a.id === accountId);
        if (!account) return false;
        return account.username === currentUser.username;
    };

    // 获取当前用户可访问的账号ID列表
    const getAccessibleAccountIds = (req) => {
        const currentUser = req.currentUser;
        if (!currentUser) return [];
        // 管理员可以访问所有账号
        if (currentUser.role === 'admin') {
            const accounts = getAccountList();
            return accounts.map(a => a.id);
        }
        // 普通用户只能访问自己的账号
        const accounts = getAccountList(currentUser.username);
        return accounts.map(a => a.id);
    };

    // 根据用户对象获取可访问的账号ID列表（用于WebSocket）
    const getAccessibleAccountIdsForUser = (user) => {
        if (!user) return [];
        // 管理员可以访问所有账号
        if (user.role === 'admin') {
            const accounts = getAccountList();
            return accounts.map(a => a.id);
        }
        // 普通用户只能访问自己的账号
        const accounts = getAccountList(user.username);
        return accounts.map(a => a.id);
    };

    /**
     * 判断一个错误是否属于"业务上可预期"的失败 —— 这类应该回 200 + {ok:false,error},
     * 而不是 500。
     *
     * 为什么必须区分:
     *   原先只认 "账号未运行" / "API Timeout" 两种, 于是所有其他失败都变成 500:
     *     · 牧场场景未解锁(1045002) → 500
     *     · 游戏服务端返回业务错误码(code=xxxx) → 500
     *     · 请求队列已满 / 连接未打开 → 500
     *     · 操作条件不满足(等级不足、已售罄、次数用完) → 500
     *   结果就是面板上"好多按钮点一下就报 500", 但它们其实都是正常业务反馈。
     *
     * 500 应该留给**真故障**: 代码 bug、未捕获异常、依赖不可用。
     */
    const isSoftRuntimeError = (err) => {
        const msg = String((err && err.message) || '');
        if (!msg) return false;
        // 1) 账号/连接状态类
        if (msg === '账号未运行' || msg === 'API Timeout') return true;
        if (/连接未打开|请求队列已满|请求超时|连接已断开|未登录/.test(msg)) return true;
        // 2) 游戏服务端返回的业务错误码(形如 "... 错误: code=1045002 xxx")
        if (/code=\d+/.test(msg)) return true;
        // 3) 明确的业务条件不满足(各服务里手写的错误文案)
        if (/未解锁|等级不足|已达限购|已售罄|次数已用完|未开放|不存在|已过期|无可|没有可/.test(msg)) return true;
        // 4) 参数校验类(用户/前端传参不全, 属 400 语义, 不该是 500)
        //    例: ranch.js 的 "缺少幼崽物品 id" / "需要指定槽位" / "需要指定好友 gid"
        if (/^缺少|^需要指定|^参数错误|参数不合法|^无效的/.test(msg)) return true;
        return false;
    };

    /**
     * 账号级接口的统一入口: 取账号 → 校验归属 → 调 provider → 统一回包。
     *
     * 为什么需要它:
     *   面板里有一大批"读 x-account-id 然后直接转发给 provider"的接口。
     *   这些接口原先各自手写样板, 结果是**大批漏掉了账号归属校验** ——
     *   普通用户可以拿别人的账号 ID 调 /api/pet/feed、/api/activity/draw
     *   这类会真实改动数据的接口, 属于越权。
     *   统一走这里之后, "校验归属"是不可能忘的一步, 样板也只剩一行。
     *
     * @param handler (accountId, req) => data | Promise<data>
     */
    const withAccount = (handler, options = {}) => async (req, res) => {
        if (options.requireProvider !== false && !provider) {
            return res.json({ ok: false, error: 'Provider not ready' });
        }
        const accountId = getAccId(req);
        if (!accountId) {
            return res.json({ ok: false, error: 'Missing x-account-id' });
        }
        if (!checkAccountAccess(req, accountId)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const data = await handler(accountId, req);
            res.json({ ok: true, data });
        } catch (e) {
            if (options.softErrors === false) {
                return res.status(500).json({ ok: false, error: e.message });
            }
            return handleApiError(res, e);
        }
    };

    function handleApiError(res, err) {
        if (isSoftRuntimeError(err)) {
            return res.json({ ok: false, error: err.message });
        }
        return res.status(500).json({ ok: false, error: err.message });
    }

    const resolveAccId = (rawRef) => {
        const input = normalizeAccountRef(rawRef);
        if (!input) return '';

        if (provider && typeof provider.resolveAccountId === 'function') {
            const resolvedByProvider = normalizeAccountRef(provider.resolveAccountId(input));
            if (resolvedByProvider) return resolvedByProvider;
        }

        const resolved = resolveAccountId(getAccountList(), input);
        return resolved || input;
    };

    // Helper to get account ID from header
    function getAccId(req) {
        return resolveAccId(req.headers['x-account-id']);
    }

    // API: 完整状态
    app.get('/api/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = provider.getStatus(id);
            if (data && data.status) {
                const { level, exp } = data.status;
                const progress = getLevelExpProgress(level, exp);
                data.levelProgress = progress;
            }
            res.json({ ok: true, data });
        } catch (e) {
            res.json({ ok: false, error: e.message });
        }
    });

    app.post('/api/automation', async (req, res) => {
        const id = getAccId(req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            let lastData = null;
            for (const [k, v] of Object.entries(req.body)) {
                lastData = await provider.setAutomation(id, k, v);
            }
            res.json({ ok: true, data: lastData || {} });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/fertilizer/buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const type = String(req.body?.type || 'organic');
            const count = Number(req.body?.count) || 0;
            const bought = await provider.buyFertilizer(id, type, count);
            res.json({ ok: true, bought });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 罐头桶检测并自动购买(与化肥同构; 设置页保存后立即检测用)
    app.post('/api/ranch/cans/check-and-buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const result = await provider.checkAndBuyCans(id, {
                buyNormal: req.body?.buyNormal,
                buyOrganic: req.body?.buyOrganic,
                normalCount: Number(req.body?.normalCount) || undefined,
                normalThresholdHours: Number(req.body?.normalThresholdHours) || undefined,
                organicCount: Number(req.body?.organicCount) || undefined,
                organicThresholdHours: Number(req.body?.organicThresholdHours) || undefined,
            });
            res.json({ ok: true, ...result });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 检测化肥容器并自动购买
    app.post('/api/fertilizer/check-and-buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const buyOrganic = req.body?.buyOrganic ?? false;
            const buyNormal = req.body?.buyNormal ?? false;
            const organicCount = Number(req.body?.organicCount) || 0;
            const organicThresholdHours = Number(req.body?.organicThresholdHours) || 0;
            const normalCount = Number(req.body?.normalCount) || 0;
            const normalThresholdHours = Number(req.body?.normalThresholdHours) || 0;

            const result = await provider.checkAndBuyFertilizer(id, {
                buyOrganic,
                buyNormal,
                organicCount,
                organicThresholdHours,
                normalCount,
                normalThresholdHours,
            });
            res.json({ ok: true, ...result });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 农田详情
    app.get('/api/lands', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getLands(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 好友列表
    app.get('/api/friends', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const forceSync = req.query.forceSync === 'true';

        try {
            const data = await provider.getFriends(id, forceSync);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // 清除好友列表缓存
    app.post('/api/friends/clear-cache', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            await provider.clearFriendsCache(id);
            res.json({ ok: true });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // 访客
    app.get('/api/interact-records', withAccount(accountId => provider.getInteractRecords(accountId)));
    // API: 好友农田详情
    app.get('/api/friend/:gid/lands', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getFriendLands(id, req.params.gid);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 对指定好友执行单次操作（偷菜/浇水/除草/捣乱）
    app.post('/api/friend/:gid/op', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const opType = String((req.body || {}).opType || '');
            const data = await provider.doFriendOp(id, req.params.gid, opType);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 好友黑名单
    app.get('/api/friend-blacklist', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const gids = store.getFriendBlacklist ? store.getFriendBlacklist(id) : [];
        
        // 尝试获取好友列表以附加昵称和头像
        let friendsList = [];
        try {
            if (provider && typeof provider.getFriends === 'function') {
                friendsList = await provider.getFriends(id) || [];
            }
        } catch {
            // 忽略获取好友列表失败
        }
        
        // 构建好友信息映射
        const friendMap = new Map();
        for (const f of friendsList) {
            const gid = Number(f && f.gid);
            if (gid > 0) {
                friendMap.set(gid, {
                    name: f.name || f.remark || '',
                    avatarUrl: f.avatarUrl || f.avatar_url || '',
                });
            }
        }
        
        // 构建带好友信息的黑名单
        const list = gids.map(gid => {
            const info = friendMap.get(Number(gid)) || {};
            return {
                gid: Number(gid),
                name: info.name || '',
                avatarUrl: info.avatarUrl || '',
            };
        });
        
        res.json({ ok: true, data: list });
    });

    app.post('/api/friend-blacklist/toggle', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const gid = Number((req.body || {}).gid);
        if (!gid) return res.status(400).json({ ok: false, error: 'Missing gid' });
        const current = store.getFriendBlacklist ? store.getFriendBlacklist(id) : [];
        let next;
        if (current.includes(gid)) {
            next = current.filter(g => g !== gid);
        } else {
            next = [...current, gid];
        }
        const savedGids = store.setFriendBlacklist ? store.setFriendBlacklist(id, next) : next;
        
        // 同步配置到 worker 进程
        if (provider && typeof provider.broadcastConfig === 'function') {
            provider.broadcastConfig(id);
        }
        
        // 尝试获取好友列表以附加昵称和头像
        let friendsList = [];
        try {
            if (provider && typeof provider.getFriends === 'function') {
                friendsList = await provider.getFriends(id) || [];
            }
        } catch {
            // 忽略获取好友列表失败
        }
        
        // 构建好友信息映射
        const friendMap = new Map();
        for (const f of friendsList) {
            const fGid = Number(f && f.gid);
            if (fGid > 0) {
                friendMap.set(fGid, {
                    name: f.name || f.remark || '',
                    avatarUrl: f.avatarUrl || f.avatar_url || '',
                });
            }
        }
        
        // 构建带好友信息的黑名单
        const saved = savedGids.map(g => {
            const info = friendMap.get(Number(g)) || {};
            return {
                gid: Number(g),
                name: info.name || '',
                avatarUrl: info.avatarUrl || '',
            };
        });
        
        res.json({ ok: true, data: saved });
    });

    // ============ 好友GID管理 API ============
    function buildKnownFriendGidSettings(accountId) {
        return {
            knownFriendGids: store.getKnownFriendGids ? store.getKnownFriendGids(accountId) : [],
            knownFriendGidSyncCooldownSec: store.getKnownFriendGidSyncCooldownSec
                ? store.getKnownFriendGidSyncCooldownSec(accountId)
                : 600,
            friendsListCacheTtlSec: store.getFriendsListCacheTtlSec
                ? store.getFriendsListCacheTtlSec(accountId)
                : 60,
        };
    }

    // 获取已知好友GID设置
    app.get('/api/friend-known-gids', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            return res.json({ ok: true, data: buildKnownFriendGidSettings(id) });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    // 保存已知好友GID设置
    app.post('/api/friend-known-gids', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            if (body.knownFriendGids !== undefined && store.setKnownFriendGids) {
                store.setKnownFriendGids(id, body.knownFriendGids);
            }
            if (body.knownFriendGidSyncCooldownSec !== undefined && store.setKnownFriendGidSyncCooldownSec) {
                store.setKnownFriendGidSyncCooldownSec(id, body.knownFriendGidSyncCooldownSec);
            }
            if (body.friendsListCacheTtlSec !== undefined && store.setFriendsListCacheTtlSec) {
                store.setFriendsListCacheTtlSec(id, body.friendsListCacheTtlSec);
            }
            // 同步配置到 worker 进程
            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(id);
            }
            return res.json({ ok: true, data: buildKnownFriendGidSettings(id) });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    // 移除单个好友GID
    app.post('/api/friend-known-gids/remove', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const gid = Number((req.body || {}).gid);
        if (!Number.isFinite(gid) || gid <= 0) {
            return res.status(400).json({ ok: false, error: 'GID 无效' });
        }

        try {
            const current = store.getKnownFriendGids ? store.getKnownFriendGids(id) : [];
            const next = Array.isArray(current) ? current.filter(item => Number(item) !== gid) : [];
            if (store.setKnownFriendGids) {
                store.setKnownFriendGids(id, next);
            }
            // 同步配置到 worker 进程
            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(id);
            }
            return res.json({ ok: true, data: buildKnownFriendGidSettings(id) });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    // 批量添加好友GID
    app.post('/api/friend-known-gids/batch-add', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const gids = (req.body || {}).gids;
        if (!Array.isArray(gids) || gids.length === 0) {
            return res.status(400).json({ ok: false, error: 'GID 列表无效' });
        }

        try {
            const current = store.getKnownFriendGids ? store.getKnownFriendGids(id) : [];
            const currentSet = new Set(current.map(Number));
            let addedCount = 0;
            for (const gid of gids) {
                const num = Number(gid);
                if (!Number.isFinite(num) || num <= 0) continue;
                if (!currentSet.has(num)) {
                    currentSet.add(num);
                    addedCount++;
                }
            }
            const next = Array.from(currentSet);
            if (store.setKnownFriendGids) {
                store.setKnownFriendGids(id, next);
            }
            // 同步配置到 worker 进程
            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(id);
            }
            return res.json({ 
                ok: true, 
                data: buildKnownFriendGidSettings(id),
                addedCount,
            });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    // 批量删除未同步的好友GID
    app.post('/api/friend-known-gids/batch-remove', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const gids = (req.body || {}).gids;
        if (!Array.isArray(gids) || gids.length === 0) {
            return res.json({ ok: true, data: buildKnownFriendGidSettings(id), removedCount: 0 });
        }

        try {
            const current = store.getKnownFriendGids ? store.getKnownFriendGids(id) : [];
            const removeSet = new Set(gids.map(Number).filter(n => Number.isFinite(n) && n > 0));
            const next = current.filter(gid => !removeSet.has(Number(gid)));
            const removedCount = current.length - next.length;

            if (removedCount > 0 && store.setKnownFriendGids) {
                store.setKnownFriendGids(id, next);
            }

            return res.json({ 
                ok: true, 
                data: buildKnownFriendGidSettings(id),
                removedCount,
            });
        } catch (e) {
            return handleApiError(res, e);
        }
    });

    // API: 蔬菜黑名单
    app.get('/api/plant-blacklist', authRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            if (!accountId) return res.status(400).json({ ok: false, error: 'Missing accountId' });

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const list = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            res.json({ ok: true, data: list });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.post('/api/plant-blacklist', authRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            if (!accountId) return res.status(400).json({ ok: false, error: 'Missing accountId' });

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const seedId = Number((req.body || {}).seedId);
            if (!seedId) return res.status(400).json({ ok: false, error: 'Missing seedId' });

            const current = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];

            if (!current.includes(seedId)) {
                const next = [...current, seedId];
                if (store.setPlantBlacklist) {
                    store.setPlantBlacklist(accountId, next);
                }
            }

            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(accountId);
            }

            const saved = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            res.json({ ok: true, data: saved });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.delete('/api/plant-blacklist/:seedId', authRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            if (!accountId) return res.status(400).json({ ok: false, error: 'Missing accountId' });

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const seedId = Number(req.params.seedId);
            if (!seedId) return res.status(400).json({ ok: false, error: 'Missing seedId' });

            const current = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            const next = current.filter(id => id !== seedId);

            if (store.setPlantBlacklist) {
                store.setPlantBlacklist(accountId, next);
            }

            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(accountId);
            }

            const saved = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            res.json({ ok: true, data: saved });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 批量添加蔬菜黑名单
    app.post('/api/plant-blacklist/batch', authRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            if (!accountId) return res.status(400).json({ ok: false, error: 'Missing accountId' });

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const seedIds = (req.body || {}).seedIds || [];
            if (!Array.isArray(seedIds)) {
                return res.status(400).json({ ok: false, error: 'seedIds must be an array' });
            }

            const current = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            const merged = [...new Set([...current, ...seedIds.map(Number).filter(n => Number.isFinite(n) && n > 0)])];

            if (store.setPlantBlacklist) {
                store.setPlantBlacklist(accountId, merged);
            }

            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(accountId);
            }

            const saved = store.getPlantBlacklist ? store.getPlantBlacklist(accountId) : [];
            res.json({ ok: true, data: saved });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 清空蔬菜黑名单
    app.delete('/api/plant-blacklist', authRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            if (!accountId) return res.status(400).json({ ok: false, error: 'Missing accountId' });

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            if (store.setPlantBlacklist) {
                store.setPlantBlacklist(accountId, []);
            }

            if (provider && typeof provider.broadcastConfig === 'function') {
                provider.broadcastConfig(accountId);
            }

            res.json({ ok: true, data: [] });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 种子列表
    app.get('/api/seeds', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getSeeds(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 购买种子
    app.post('/api/seeds/buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const { goodsId, num, price } = req.body || {};
        if (!goodsId || !num || num <= 0) {
            return res.status(400).json({ ok: false, error: '参数错误' });
        }

        try {
            const data = await provider.buySeed(id, goodsId, num, price);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 购买牧草种子(shop18 道具组, goods 2129, 20金币/个 — 2026-11-24 抓包定案)
    app.post('/api/seeds/grass-seed/buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const count = Number((req.body || {}).count) || 1;
        try {
            const data = await provider.buyGrassSeed(id, count);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 神秘商店当前激活 NPC 及在售商品
    app.get('/api/mystery-shop', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getMysteryShop(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 购买神秘商店商品
    app.post('/api/mystery-shop/buy', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        const { goodsId } = req.body || {};
        if (!goodsId) {
            return res.status(400).json({ ok: false, error: '参数错误' });
        }

        try {
            const data = await provider.buyMystery(id, goodsId);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 背包物品
    // API: 图鉴列表
    // API: 雨落成诗 概览
    app.get('/api/weather/overview', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getWeatherOverview(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 购买天气采集瓶
    app.post('/api/weather/buy-bottle', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const count = Number(req.body && req.body.count) || 1;
            const data = await provider.buyWeatherBottle(id, count);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 对好友使用采集瓶
    app.post('/api/weather/use-on-friend', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const friendUid = req.body && req.body.friendUid;
            if (!friendUid) return res.status(400).json({ ok: false, error: '缺少 friendUid' });
            const data = await provider.useWeatherBottleOnFriend(id, friendUid);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 对自己使用雷雨召唤瓶
    app.post('/api/weather/use-thunder', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.useWeatherThunderBottle(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 升级气象研究档位
    app.post('/api/weather/upgrade-research', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const tierId = req.body && req.body.tierId;
            if (!tierId) return res.status(400).json({ ok: false, error: '缺少 tierId' });
            const data = await provider.upgradeWeatherResearch(id, tierId);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 立即执行气象研究自动升级
    app.post('/api/weather/run-research', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runWeatherResearchNow(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 立即执行雨落成诗每日自动化
    app.post('/api/weather/run-now', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runWeatherTasksNow(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 公益小红花 =====
    // API: 概览
    app.get('/api/charity/overview', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getCharityOverview(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 领取公益礼包
    app.post('/api/charity/claim-gift', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.claimCharityGift(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 送出爱心
    app.post('/api/charity/send-love', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.sendCharityLove(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 领取个人爱心档位奖励 (cmd=37)
    app.post('/api/charity/claim-tier', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const threshold = Number(req.body && req.body.threshold);
        if (!threshold || threshold <= 0) return res.status(400).json({ ok: false, error: '缺少 threshold' });
        try {
            const data = await provider.claimCharityTier(id, threshold);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 分享
    app.post('/api/charity/share', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.shareCharity(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 立即执行公益小红花每日自动化
    app.post('/api/charity/run-now', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runCharityTasksNow(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 萌宠游记 =====
    // API: 概览
    app.get('/api/mengchong/overview', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getMengchongOverview(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ============ 牧场 API ============
    // 牧场详情(动物/牧草/经验/每日操作次数)
    app.get('/api/ranch/overview', withAccount(accountId => provider.getRanchOverview(accountId)));

    // 一键巡牧场: 收获 → 催产 → 喂食
    app.post('/api/ranch/care', withAccount((accountId, req) => provider.runRanchCare(accountId, req.body || {})));

    // 单项操作: {op: harvest|produce|feed, slot?, feedType?, count?}
    app.post('/api/ranch/operate', withAccount((accountId, req) => provider.operateRanch(accountId, req.body || {})));

    // 幼崽收益排行(对照农场的 /api/analytics) —— 需要账号, 因为要拉实时商城价
    // 牧场幼崽分析(对照 /api/analytics 的 getPlantRankings)
    //   排序键与农场同构: exp / fert_exp / profit / fert_profit (+ ratio/cost/level/name)
    //
    // ⭐ 数据来源(2026-11-19):
    //   周期/经验来自官方 MCAnimalConfig + 服务端 #21 → admin 进程即可算全部 28 种,
    //   不再依赖 worker 内存(重启后分析页不会变空白)。
    //   商城价优先实时拉取; 账号没跑/拉取失败时退回离线快照(MCRanchCubShop.json),
    //   保证"没养过的动物也有分析数据"。
    app.get('/api/ranch/analytics', async (req, res) => {
        const sortBy = String(req.query.sort || 'ratio');
        const { getCubRankings, getOfflineCubShop } = require('../services/ranch-analytics');
        const accountId = getAccId(req);
        if (accountId && !checkAccountAccess(req, accountId)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        let shop = null;
        let source = 'live';
        let liveError = '';
        // 幼崽商店的解锁条件 = 大农场等级(MCGoods: "最低大农场等级:N")。
        // 前端能读到账号状态, 直接把它带下来, 后端据此判定 unlocked;
        // 不带时退回 worker 里的登录态(离线快照只能这样判)。
        const levelParam = Number(req.query.playerLevel) || 0;
        if (accountId && provider) {
            try {
                shop = await provider.getCubShop(accountId);
            } catch (e) {
                liveError = e.message;
            }
        }
        if (!Array.isArray(shop) || shop.length === 0) {
            // 实时拉不到 → 用官方 MCGoods 的快照兜底(同样按等级门槛判定解锁)
            shop = getOfflineCubShop(levelParam);
            source = 'offline';
        } else if (liveError) {
            // 实时成功但中途有告警(如余额读不到) —— 不影响价格, 照实标注
            source = 'live';
        }
        const rows = getCubRankings(shop, sortBy);
        // 实时商城只返回"已解锁/未解锁"的完整列表; 若它缺了某些动物, 用快照补齐,
        // 保证分析页永远覆盖全部 28 种(补齐行的 unlocked 同样按等级判定)。
        if (source === 'live') {
            const have = new Set(rows.map(r => r.animalId));
            const missing = getOfflineCubShop(levelParam).filter(g => !have.has(g.animalId));
            if (missing.length) {
                const patched = getCubRankings([...shop, ...missing], sortBy);
                res.json({
                    ok: true, data: patched, sort: sortBy, source: 'live+snapshot',
                    count: patched.length, liveError: liveError || null,
                });
                return;
            }
        }
        res.json({
            ok: true,
            data: rows,
            sort: sortBy,
            source,
            count: rows.length,
            liveError: liveError || null,
        });
    });

    // 牧场商城(道具 + 幼崽分类)
    app.get('/api/ranch/shop', withAccount((accountId, req) => provider.getRanchShop(accountId, req.query.category || 'all'), { softErrors: true }));
    // 手动买牧草
    app.post('/api/ranch/grass/buy', withAccount((accountId, req) => provider.buyGrass(accountId, (req.body || {}).count || 10), { softErrors: true }));

    // 幼崽商店(带收益比, 供"利益最大"展示) + 金券余额(面板加购要校验)
    app.get('/api/ranch/cub-shop', withAccount(async (accountId) => {
        const shop = await provider.getCubShop(accountId);
        const best = shop.find(g => g.unlocked && g.valueRatio > 0) || null;
        // 余额读不到不报错, 返回 null 让前端不做余额拦截
        const voucher = await provider.getVoucherBalance(accountId).catch(() => null);
        return { shop, best, voucher };
    }));

    // 幼崽策略"实际会买哪只" —— 设置页的预览框用它, 保证与自动购买走同一套逻辑。
    // 之前预览走 /api/ranch/analytics?sort=xx(独立排序), 购买走 applyCubStrategy,
    // 两边对"指标全缺"的处理不同 → 预览显示兔子、实际买了鸡(线上 2026-11-19)。
    //
    // ⚠ 2026-11-19 再修: 预览必须跟随**界面上还没保存**的选择。
    //   query 里可带 strategy / fallback / priority / exclude / count,
    //   不带则读已保存配置(与自动购买完全一致)。
    app.get('/api/ranch/cub-strategy-pick', withAccount(
        (accountId, req) => {
            const q = req.query || {};
            const parseIds = (v) => {
                if (v === undefined || v === null || v === '') return undefined;
                const raw = Array.isArray(v) ? v : String(v).split(',');
                const ids = raw.map(x => Number(x)).filter(n => Number.isFinite(n) && n > 0);
                return ids;
            };
            const opts = {
                strategy: q.strategy ? String(q.strategy) : '',
                fallback: q.fallback ? String(q.fallback) : '',
                priority: parseIds(q.priority),
                exclude: parseIds(q.exclude),
            };
            return provider.getCubStrategyPick(accountId, opts);
        },
        { softErrors: true },
    ));

    // 游商(兑换集市)
    app.get('/api/ranch/rotation-shop', withAccount(async (accountId) => {
        const shop = await provider.getRotationShop(accountId);
        return { open: shop.open, refreshAt: shop.refreshAt, groups: shop.groups, goods: shop.goods };
    }));

    // 饲养重量档位(兴牧庆典奖励表)
    app.get('/api/ranch/weight-score', withAccount(accountId => provider.getRanchWeightScore(accountId)));

    // API: 领取每日免费稀有种子礼包
    app.post('/api/mengchong/claim-free-gift', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.claimMengchongFreeGift(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 萌宠主活动操作 (cmd 27/29/31/32/47/49)
    app.post('/api/mengchong/operate', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.mengchongOperate(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 投喂比熊 (cmd=29)
    app.post('/api/mengchong/feed', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.feedMengchongPet(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 刷新锦囊 (每日 1 次免费)
    app.post('/api/mengchong/wish-bag/refresh', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.refreshMengchongWishBags(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 选择锦囊
    app.post('/api/mengchong/wish-bag/select', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const charmId = Number(req.body && req.body.charmId);
        const key = String((req.body && req.body.key) || '').trim();
        if (!charmId && !key) return res.status(400).json({ ok: false, error: '缺少 charmId 或 key' });
        try {
            const data = charmId
                ? await provider.selectMengchongCharm(id, charmId)
                : await provider.selectMengchongWishBag(id, key);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 防封号(低调)模式状态
    app.get('/api/stealth/status', async (req, res) => {
        try {
            const data = provider.getStealthStatus();
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 手动上线/下线一次 (action: online | offline)
    app.post('/api/stealth/force', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const action = String((req.body && req.body.action) || 'online').toLowerCase();
        try {
            const data = await provider.forceStealth(id, action === 'offline' ? 'offline' : 'online');
            if (data && data.ok === false) {
                return res.json({ ok: false, error: data.message || data.reason || '操作未生效', data });
            }
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 萌宠游记玩法说明 (活动 desc)
    app.get('/api/mengchong/rules', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getMengchongRules(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 拾物小铺列表
    app.get('/api/mengchong/shop', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getMengchongShop(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 拾物小铺兑换 (消耗幸运星)
    app.post('/api/mengchong/shop-exchange', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const goodsId = Number(req.body && req.body.goodsId);
        const count = Math.max(1, Math.min(99, Number(req.body && req.body.count) || 1));
        if (!goodsId) return res.status(400).json({ ok: false, error: '缺少 goodsId' });
        try {
            const data = await provider.exchangeMengchongShopGoods(id, goodsId, count);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 自动投喂 (循环投喂直到元气糕不足)
    app.post('/api/mengchong/auto-feed', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.autoFeedMengchongPet(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 领取比熊犬 (成年后解锁宠物)
    app.post('/api/mengchong/claim-pet', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.claimMengchongBearPet(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 寻宝
    app.post('/api/mengchong/treasure-hunt', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.mengchongTreasureHunt(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 点亮爪印手记 (cmd=49)
    app.post('/api/mengchong/unlock-handnote', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const handnoteId = Number(req.body && req.body.handnoteId);
        if (!handnoteId) return res.status(400).json({ ok: false, error: '缺少 handnoteId' });
        try {
            const data = await provider.unlockMengchongHandnote(id, handnoteId);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 领取爪印手记奖励 (cmd=32)
    app.post('/api/mengchong/claim-handnote', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const handnoteId = Number(req.body && req.body.handnoteId);
        if (!handnoteId) return res.status(400).json({ ok: false, error: '缺少 handnoteId' });
        try {
            const data = await provider.claimMengchongHandnote(id, handnoteId);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // API: 立即执行萌宠游记每日自动化
    app.post('/api/mengchong/run-now', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runMengchongTasksNow(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.get('/api/illustrated', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getIllustrated(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 领取图鉴奖励
    app.post('/api/illustrated/claim', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.claimIllustrated(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // ===== 图鉴激活计划(2026-12-08) =====
    // GET  /api/illustrated/plan?mode=normal|golden|both  未激活清单 + 每条能不能种
    // POST /api/illustrated/plan/run  { mode?, maxTargets? }  手动跑一轮(买 1 颗 → 种 1 块)
    // POST /api/illustrated/plan/sync  把已激活的补进 done(永不再种)
    app.get('/api/illustrated/plan', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const data = await provider.getIllustratedPlan(id, String(req.query.mode || ''));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.post('/api/illustrated/plan/run', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const body = req.body || {};
            const data = await provider.runIllustratedPlan(id, String(body.mode || ''), Number(body.maxTargets) || 1);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.post('/api/illustrated/plan/sync', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const body = req.body || {};
            const data = await provider.syncIllustratedPlan(id, String(body.mode || ''));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // ===== 牧场图鉴激活计划(2026-12-08) =====
    // GET  /api/ranch/plan?mode=normal|huge|both  普通图鉴未激活清单 + 巨大图鉴重量档位
    // POST /api/ranch/plan/run      手动做一轮(普通: 买 1 只幼崽; 巨大: 放 1 只巨大幼崽)
    // POST /api/ranch/plan/sync     把已激活的补进 done(永不再做)
    app.get('/api/ranch/plan', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const data = await provider.getRanchPlan(id, String(req.query.mode || ''));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.post('/api/ranch/plan/run', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const body = req.body || {};
            const data = await provider.runRanchPlan(id, String(body.mode || ''));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.post('/api/ranch/plan/sync', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        try {
            const body = req.body || {};
            const data = await provider.syncRanchPlan(id, String(body.mode || ''));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    app.get('/api/bag', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getBag(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 使用背包物品
    app.post('/api/bag/use', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const { itemId, count } = req.body;
            if (!itemId) return res.status(400).json({ ok: false, error: '缺少 itemId' });
            const data = await provider.useItem(id, Number(itemId), Math.max(1, Number(count) || 1));
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 出售背包物品
    app.post('/api/bag/sell', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const { items } = req.body;
            if (!Array.isArray(items) || items.length === 0) {
                return res.status(400).json({ ok: false, error: '缺少出售物品列表' });
            }
            const data = await provider.sellItems(id, items);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 获取背包种子列表
    // ===== 牧场背包(独立于农场仓库) =====
    app.get('/api/ranch/bag', withAccount(accountId => provider.getRanchBag(accountId), { softErrors: true }));
    app.get('/api/ranch/bag/tabs', withAccount(accountId => provider.getRanchBagTabs(accountId), { softErrors: true }));
    // 使用牧场道具(与农场 /api/bag/use 同构, 内部先切到牧场场景)
    app.post('/api/ranch/bag/use', withAccount((accountId, req) => {
        const body = req.body || {};
        const itemId = Number(body.itemId) || 0;
        const count = Math.max(1, Number(body.count) || 1);
        const uid = Number(body.uid) || 0;
        if (!itemId) throw new Error('缺少 itemId');
        return provider.useRanchItem(accountId, itemId, count, uid);
    }));
    // 出售牧场产物(skipFarmFilter, 否则农场果实过滤器会把牧场物挡掉)
    app.post('/api/ranch/bag/sell', withAccount((accountId, req) => {
        const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
        if (!items.length) throw new Error('没有可出售的物品');
        return provider.sellRanchItems(accountId, items);
    }));

    // 牧场任务(独立于农场任务, scene_id=2): 查看 + 手动领取
    app.get('/api/ranch/tasks', withAccount(accountId => provider.getRanchTasks(accountId), { softErrors: true }));
    app.post('/api/ranch/tasks/claim', withAccount(accountId => provider.claimRanchTasks(accountId), { softErrors: true }));

    app.get('/api/bag/seeds', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getBagSeeds(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 每日礼包状态总览
    app.get('/api/daily-gifts', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.getDailyGifts(id);
            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 启动账号
    app.post('/api/accounts/:id/start', (req, res) => {
        try {
            const accountId = resolveAccId(req.params.id);

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const ok = provider.startAccount(accountId);
            if (!ok) {
                return res.status(404).json({ ok: false, error: 'Account not found' });
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 停止账号
    app.post('/api/accounts/:id/stop', (req, res) => {
        try {
            const accountId = resolveAccId(req.params.id);

            // 检查权限
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const ok = provider.stopAccount(accountId);
            if (!ok) {
                return res.status(404).json({ ok: false, error: 'Account not found' });
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 农场一键操作

    app.post('/api/accounts/:id/kickout-code-refresh', (req, res) => {
        try {
            const accountId = resolveAccId(req.params.id);
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const enabled = !!(req.body && req.body.enabled);
            const data = addOrUpdateAccount({ id: accountId, keepRunningOnKickout: enabled });
            if (provider.broadcastConfig) {
                provider.broadcastConfig(accountId);
            }
            if (provider.addAccountLog) {
                provider.addAccountLog(
                    'update',
                    enabled ? '已启用农场 Code 刷新' : '已禁用农场 Code 刷新',
                    accountId,
                    accountId,
                    { reason: 'kickout_code_refresh_toggle' }
                );
            }
            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 单地块操作(每块地单独操作: 浇水/除草/除虫/收获/铲除/施肥/种植/升级/解锁)
    app.post('/api/land/operate', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const { landId, masterLandId, op, seedId, fertilizerId } = req.body || {};
        if (!landId || !op) return res.status(400).json({ ok: false, error: '缺少 landId 或 op' });
        try {
            const data = await provider.operateLand(id, { landId, masterLandId, op, seedId, fertilizerId });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/farm/operate', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const { opType } = req.body; // 'harvest', 'clear', 'plant', 'all'
            await provider.doFarmOp(id, opType);
            res.json({ ok: true });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // API: 数据分析
    app.get('/api/analytics', async (req, res) => {
        try {
            const sortBy = req.query.sort || 'exp';
            const { getPlantRankings } = require('../services/analytics');
            const data = getPlantRankings(sortBy);
            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 设置页统一保存（单次写入+单次广播）
    app.post('/api/settings/save', async (req, res) => {
        const id = getAccId(req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = await provider.saveSettings(id, req.body || {});
            res.json({ ok: true, data: data || {} });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 设置面板主题
    app.post('/api/settings/theme', async (req, res) => {
        try {
            const theme = String((req.body || {}).theme || '');
            const data = await provider.setUITheme(theme);
            res.json({ ok: true, data: data || {} });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 保存下线提醒配置
    app.post('/api/settings/offline-reminder', async (req, res) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const currentUser = req.currentUser;

            // 必须登录才能保存下线提醒配置
            if (!currentUser) {
                return res.status(401).json({ ok: false, error: '未登录' });
            }

            // 保存到用户隔离的配置中
            const data = store.setOfflineReminder
                ? store.setOfflineReminder(body, currentUser.username)
                : {};
            res.json({ ok: true, data: data || {} });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 测试下线提醒推送（不落盘）
    app.post('/api/settings/offline-reminder/test', async (req, res) => {
        try {
            const currentUser = req.currentUser;
            const saved = store.getOfflineReminder && currentUser
                ? store.getOfflineReminder(currentUser.username)
                : {};
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const cfg = { ...(saved || {}), ...body };

            const channel = String(cfg.channel || '').trim().toLowerCase();
            const endpoint = String(cfg.endpoint || '').trim();
            const token = String(cfg.token || '').trim();
            const titleBase = String(cfg.title || '账号下线提醒').trim();
            const msgBase = String(cfg.msg || '账号下线').trim();

            if (!channel) {
                return res.status(400).json({ ok: false, error: '推送渠道不能为空' });
            }
            if (channel === 'webhook' && !endpoint) {
                return res.status(400).json({ ok: false, error: 'Webhook 渠道需要填写接口地址' });
            }

            const now = new Date();
            const ts = now.toISOString().replace('T', ' ').slice(0, 19);
            const { sendPushooMessage } = require('../services/push');
            const ret = await sendPushooMessage({
                channel,
                endpoint,
                token,
                title: `${titleBase}（测试）`,
                content: `${msgBase}\n\n这是一条下线提醒测试消息。\n时间: ${ts}`,
            });

            if (!ret) {
                return res.status(400).json({ ok: false, error: '推送失败：无返回结果' });
            }
            
            const isSuccess = ret.ok || 
                ret.code === 'ok' || 
                ret.code === '0' || 
                String(ret.msg || '').includes('成功') ||
                String(ret.raw?.status || '').toLowerCase() === 'success';
            
            if (!isSuccess && ret.msg && !String(ret.msg).includes('成功')) {
                return res.status(400).json({ ok: false, error: ret.msg || '推送失败', data: ret });
            }
            return res.json({ ok: true, data: ret, message: ret.msg || '推送成功' });
        } catch (e) {
            return res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 获取配置
    // ===== 配置备份 / 恢复（迁移服务器用） =====
    // 导出：所有可保存的配置(store.json/accounts.json/users.json/qcby-code.json/cards.json/card-claim.json)
    app.get('/api/backup/export', (req, res) => {
        try {
            if (!req.currentUser || req.currentUser.role !== 'admin') {
                return res.status(403).json({ ok: false, error: '仅管理员可导出配置' });
            }
            const data = backup.exportConfigs();
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="qq-farm-backup-${stamp}.json"`);
            res.send(JSON.stringify(data, null, 2));
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });
    // 导入：校验 → 备份当前数据(backup-<时间>/) → 原子写入；需重启生效
    app.post('/api/backup/import', (req, res) => {
        try {
            if (!req.currentUser || req.currentUser.role !== 'admin') {
                return res.status(403).json({ ok: false, error: '仅管理员可恢复配置' });
            }
            const r = backup.importConfigs(req.body);
            if (!r.ok) return res.json({ ok: false, error: r.reason });
            res.json({
                ok: true,
                message: '导入成功，请重启服务后生效',
                data: { written: r.written, skipped: r.skipped, backupDir: r.backupDir, needRestart: true },
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.get('/api/settings', async (req, res) => {
        try {
            const id = getAccId(req);
            const currentUser = req.currentUser;

            // 检查权限（如果指定了账号ID）
            if (id && !checkAccountAccess(req, id)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            // 直接从主进程的 store 读取，确保即使账号未运行也能获取配置
            const intervals = id ? store.getIntervals(id) : {};
            const strategy = id ? store.getPlantingStrategy(id) : null;
            const preferredSeed = id ? store.getPreferredSeed(id) : null;
            const friendQuietHours = id ? store.getFriendQuietHours(id) : null;
            const automation = id ? store.getAutomation(id) : {};
            const stealDelaySeconds = id && (typeof store.getStealDelaySeconds === 'function') ? store.getStealDelaySeconds(id) : 0;
            const plantOrderRandom = id && (typeof store.getPlantOrderRandom === 'function') ? store.getPlantOrderRandom(id) : false;
            const plantDelaySeconds = id && (typeof store.getPlantDelaySeconds === 'function') ? store.getPlantDelaySeconds(id) : 0;
            const fertilizerBuyOrganicCount = id && (typeof store.getFertilizerBuyOrganicCount === 'function') ? store.getFertilizerBuyOrganicCount(id) : 0;
            const fertilizerBuyOrganicThresholdHours = id && (typeof store.getFertilizerBuyOrganicThresholdHours === 'function') ? store.getFertilizerBuyOrganicThresholdHours(id) : 10;
            const fertilizerBuyNormalCount = id && (typeof store.getFertilizerBuyNormalCount === 'function') ? store.getFertilizerBuyNormalCount(id) : 0;
            const fertilizerBuyNormalThresholdHours = id && (typeof store.getFertilizerBuyNormalThresholdHours === 'function') ? store.getFertilizerBuyNormalThresholdHours(id) : 10;
            const fertilizerBuyCheckIntervalMinutes = id && (typeof store.getFertilizerBuyCheckIntervalMinutes === 'function') ? store.getFertilizerBuyCheckIntervalMinutes(id) : 30;
            const bagSeedPriority = id && (typeof store.getBagSeedPriority === 'function') ? store.getBagSeedPriority(id) : [];
            const bagSeedFallbackStrategy = id && (typeof store.getBagSeedFallbackStrategy === 'function') ? store.getBagSeedFallbackStrategy(id) : 'level';
            // 牧场幼崽策略(独立于农场种植策略)
            const ranchCubStrategy = id && (typeof store.getRanchCubStrategy === 'function') ? store.getRanchCubStrategy(id) : 'max_profit';
            const ranchCubPriority = id && (typeof store.getRanchCubPriority === 'function') ? store.getRanchCubPriority(id) : [];
            const ranchCubExclude = id && (typeof store.getRanchCubExclude === 'function') ? store.getRanchCubExclude(id) : [];
            const ranchCubFallbackStrategy = id && (typeof store.getRanchCubFallbackStrategy === 'function') ? store.getRanchCubFallbackStrategy(id) : 'max_level';
            const plantSeedExclude = id && (typeof store.getPlantSeedExclude === 'function') ? store.getPlantSeedExclude(id) : [];
            // 防封号(低调)模式(按账号)
            const stealth = id && (typeof store.getStealthConfig === 'function')
                ? store.getStealthConfig(id)
                : { enabled: false, onlineMinMinutes: 3, onlineMaxMinutes: 8, offlineMinMinutes: 20, offlineMaxMinutes: 60, wakeForRipe: true };
            // 夺宝节奏 + 每日购买挑战书(按账号): 这两个是"读取侧白名单"最容易漏的地方,
            // 漏了会表现为"设置保存了但页面回显成默认值"(本仓库踩过两次)
            const adGiftEnabled = (id && typeof store.getAdGiftEnabled === 'function')
                ? store.getAdGiftEnabled(id)
                : true;
            // 口令码(2026-12-04): 开关 + 用户自加码(内置码在前端由 gift-code 服务汇总)
            const giftCodeCfg = (id && typeof store.getGiftCodeConfig === 'function')
                ? store.getGiftCodeConfig(id)
                : { enabled: true, codes: [] };
            // 稀有商店(2026-12-04): 只买金币位 + 看广告刷新
            const refreshShopCfg = (id && typeof store.getRefreshShopConfig === 'function')
                ? store.getRefreshShopConfig(id)
                : { enabled: true, buyWithDiamond: false, adRefresh: true, maxGoldPerSlot: 0, maxRounds: 2 };
            const milkTeaCfg = (id && typeof store.getMilkTeaConfig === 'function')
                ? store.getMilkTeaConfig(id)
                : { enabled: true, cashier: true, craft: true, speaker: false, storeName: '奶茶小铺', hireGids: [], autoHire: false, autoTask: false, autoInteract: false, autoWage: true, autoBuySeed: false, autoUpgrade: true, seedBuyCount: 1, interactType: 2 };
            // 以薯换福(2026-11-25 新活动)
            const mapleCfg = (id && typeof store.getMapleConfig === 'function')
                ? store.getMapleConfig(id)
                : { enabled: true, sell: true, autoExchange: false, exchangeRules: [] };
            const happyShareEnabled = (id && typeof store.getHappyShareEnabled === 'function')
                ? store.getHappyShareEnabled(id)
                : true;
            const mugeEnabled = (id && typeof store.getMugeEnabled === 'function')
                ? store.getMugeEnabled(id)
                : true;
            const autumnWish = (id && typeof store.getAutumnWishConfig === 'function')
                ? store.getAutumnWishConfig(id)
                : { wishEnabled: true, fireworkEnabled: false, fireworkMode: 'self', fireworkCount: 1 };
            const robThrottle = (id && typeof store.getRobThrottleConfig === 'function')
                ? store.getRobThrottleConfig(id)
                : { maxPerRun: 1, dailyLimit: 20 };
            const buyBookConfig = (id && typeof store.getBuyBookConfig === 'function')
                ? store.getBuyBookConfig(id)
                : { enabled: true, count: 2 };
            const limitedPackConfig = (id && typeof store.getLimitedPackConfig === 'function')
                ? store.getLimitedPackConfig(id)
                : { enabled: true };
            const collectionEnabled = (id && typeof store.getCollectionEnabled === 'function')
                ? store.getCollectionEnabled(id)
                : true;
            const ui = store.getUI();
            // 获取用户隔离的下线提醒配置
            const offlineReminder = store.getOfflineReminder && currentUser
                ? store.getOfflineReminder(currentUser.username)
                : { channel: 'webhook', reloginUrlMode: 'none', endpoint: '', token: '', title: '账号下线提醒', msg: '账号下线', offlineDeleteSec: 0 };
            res.json({
                ok: true,
                data: {
                    intervals,
                    strategy,
                    preferredSeed,
                    friendQuietHours,
                    automation,
                    stealDelaySeconds,
                    plantOrderRandom,
                    plantDelaySeconds,
                    fertilizerBuyOrganicCount,
                    fertilizerBuyOrganicThresholdHours,
                    fertilizerBuyNormalCount,
                    fertilizerBuyNormalThresholdHours,
                    fertilizerBuyCheckIntervalMinutes,
                    bagSeedPriority,
                    bagSeedFallbackStrategy,
                    ranchCubStrategy,
                    ranchCubPriority,
                    ranchCubExclude,
                    ranchCubFallbackStrategy,
                    plantSeedExclude,
                    // 图鉴激活计划(2026-12-08): off/normal/golden/both
                    illustratedPlanMode: (id && typeof store.getIllustratedPlanMode === 'function')
                        ? store.getIllustratedPlanMode(id)
                        : 'off',
                    // 牧场图鉴激活计划(2026-12-08): off/normal/huge/both
                    ranchIllustratedPlanMode: (id && typeof store.getRanchIllustratedPlanMode === 'function')
                        ? store.getRanchIllustratedPlanMode(id)
                        : 'off',
                    // 防封号(低调)模式
                    stealthEnabled: !!stealth.enabled,
                    stealthOnlineMinMinutes: stealth.onlineMinMinutes,
                    stealthOnlineMaxMinutes: stealth.onlineMaxMinutes,
                    stealthOfflineMinMinutes: stealth.offlineMinMinutes,
                    stealthOfflineMaxMinutes: stealth.offlineMaxMinutes,
                    stealthWakeForRipe: !!stealth.wakeForRipe,
                    // 夺宝(抢宝)
                    robTreasureIntervalMinutes: (typeof store.getRobTreasureIntervalMinutes === 'function')
                        ? store.getRobTreasureIntervalMinutes(id)
                        : 10,
                    robMaxPerRun: robThrottle.maxPerRun,
                    robDailyLimit: robThrottle.dailyLimit,
                    // 每日购买中级挑战书(150 金豆豆/个)
                    buyBookEnabled: buyBookConfig.enabled,
                    buyBookCount: buyBookConfig.count,
                    // 限时藏品礼包(按限购买满 + 买完开包)
                    limitedPackEnabled: limitedPackConfig.enabled,
                    // 典藏室(展示 + 升星 + 领评分奖励)
                    collectionEnabled,
                    // 秋祈良愿 + 放烟花
                    autumnWishEnabled: autumnWish.wishEnabled,
                    fireworkEnabled: autumnWish.fireworkEnabled,
                    fireworkMode: autumnWish.fireworkMode,
                    fireworkCount: autumnWish.fireworkCount,
                    // 快乐不独享
                    happyShareEnabled,
                    // 牧歌初启用户开关(后台总开关在 /api/activities/status 的 mugeEnabled)
                    mugeEnabled,
                    // 奶茶热销中
                    milkTeaEnabled: milkTeaCfg.enabled,
                    milkTeaCashier: milkTeaCfg.cashier,
                    milkTeaCraft: milkTeaCfg.craft,
                    milkTeaSpeaker: milkTeaCfg.speaker,
                    milkTeaStoreName: milkTeaCfg.storeName,
                    milkTeaHireGids: milkTeaCfg.hireGids || [],
                    milkTeaAutoHire: !!milkTeaCfg.autoHire,
                    milkTeaHireDuration: store.normalizeMilkTeaHireDuration(milkTeaCfg.hireDuration),
                    milkTeaAutoTask: !!milkTeaCfg.autoTask,
                    milkTeaAutoInteract: !!milkTeaCfg.autoInteract,
                    milkTeaAutoWage: milkTeaCfg.autoWage !== false,
                    milkTeaAutoBuySeed: !!milkTeaCfg.autoBuySeed,
                    milkTeaSeedBuyCount: Math.max(1, Math.min(9999, Number(milkTeaCfg.seedBuyCount) || 1)),
                    milkTeaAutoUpgrade: milkTeaCfg.autoUpgrade !== false,
                    milkTeaInteractType: milkTeaCfg.interactType || 2,
                    // 看广告礼包(跳过广告直接领)
                    adGiftEnabled,
                    // 口令码(内置码 + 自加码, 每个码每账号只兑一次)
                    giftCodeEnabled: giftCodeCfg.enabled,
                    giftCodes: giftCodeCfg.codes,
                    // 稀有商店(2026-12-04)
                    refreshShopEnabled: refreshShopCfg.enabled,
                    refreshShopBuyWithDiamond: refreshShopCfg.buyWithDiamond,
                    refreshShopAdRefresh: refreshShopCfg.adRefresh,
                    refreshShopMaxGoldPerSlot: refreshShopCfg.maxGoldPerSlot,
                    refreshShopMaxRounds: refreshShopCfg.maxRounds,
                    // 自动卖果实时是否连黄金果实一起卖
                    sellGoldenFruit: (id && typeof store.getSellGoldenFruit === 'function') ? store.getSellGoldenFruit(id) : false,
                    // 以薯换福
                    mapleEnabled: mapleCfg.enabled,
                    mapleSell: mapleCfg.sell,
                    // ⭐ 2026-12-01: `|| 3` 会把显式设的 0(不限档位) 吞成 3 — nullish 判断
                    mapleSellMinTier: (mapleCfg.sellMinTier === undefined || mapleCfg.sellMinTier === null) ? 3 : (Number(mapleCfg.sellMinTier) || 0),
                    mapleSellTargetGid: Number(mapleCfg.sellTargetGid) || 0,
                    mapleAutoExchange: !!mapleCfg.autoExchange,
                    mapleExchangeRules: mapleCfg.exchangeRules || [],
                    ui,
                    offlineReminder,
                },
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 获取默认配置
    app.get('/api/settings/default', (req, res) => {
        try {
            const defaultConfig = store.getDefaultAccountConfig ? store.getDefaultAccountConfig() : null;
            if (!defaultConfig) {
                return res.status(500).json({ ok: false, error: '无法获取默认配置' });
            }
            res.json({ ok: true, data: defaultConfig });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ 管理员权限中间件 ============
    const adminRequired = (req, res, next) => {
        if (!req.currentUser || req.currentUser.role !== 'admin') {
            return res.status(403).json({ ok: false, error: '需要管理员权限' });
        }
        next();
    };

    // ============ 公告管理 API ============
    // 获取公告（所有用户可访问）
    app.get('/api/announcement', authRequired, (req, res) => {
        try {
            const currentUser = req.currentUser;
            const announcement = store.getAnnouncement();
            const shouldShow = store.shouldShowAnnouncement(currentUser?.username);
            res.json({
                ok: true,
                data: {
                    ...announcement,
                    shouldShow,
                },
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 标记公告已读
    app.post('/api/announcement/read', authRequired, (req, res) => {
        try {
            const currentUser = req.currentUser;
            if (currentUser?.username) {
                store.markAnnouncementRead(currentUser.username);
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 设置公告（仅管理员）
    app.post('/api/admin/announcement', authRequired, adminRequired, (req, res) => {
        try {
            const { content, showOnce } = req.body || {};
            const announcement = store.setAnnouncement(content, showOnce);
            res.json({ ok: true, data: announcement });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ 系统配置 API（仅管理员） ============

    // 获取系统配置
    app.get('/api/admin/system-config', authRequired, adminRequired, (req, res) => {
        try {
            const defaultConfig = getDefaultSystemConfig();
            const savedConfig = store.getSystemConfig();
            const currentRuntime = getRuntimeConfig();
            // saved 里 serverUrl/clientVersion 可能是老版本落盘的空串(那次 bug 留下的),
            // 这里统一用"运行时实际生效值"兜底, 免得管理页回显空输入框
            const effectiveSaved = savedConfig
                ? {
                    ...savedConfig,
                    serverUrl: savedConfig.serverUrl || currentRuntime.serverUrl || defaultConfig.serverUrl,
                    clientVersion: savedConfig.clientVersion || currentRuntime.clientVersion || defaultConfig.clientVersion,
                }
                : { ...defaultConfig };
            res.json({
                ok: true,
                data: {
                    saved: effectiveSaved,
                    default: defaultConfig,
                    current: currentRuntime,
                    // 服务器下发的资源版本跟进结论(未登录过账号时为 null)
                    versionCheck: getVersionState(getAccId(req)),
                },
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 应用服务器建议的版本号(只替换资源日期段)
    //
    // 服务器只下发 res_version(资源日期), 完整版本号的三段号猜不出来, 所以这里
    // 只做"把本地版本号的日期段换成服务器给的新日期", 并明确告诉前端这是试探性的:
    // 应用后如果登录仍失败, 说明主版本号也变了, 需要用户手动填。
    app.post('/api/admin/system-config/apply-suggested-version', authRequired, adminRequired, (req, res) => {
        try {
            const accountId = getAccId(req);
            const state = getVersionState(accountId);
            if (!state) {
                return res.json({ ok: false, error: '还没有收到服务器版本信息，请先运行一次账号' });
            }
            if (!state.outdated || !state.suggested) {
                return res.json({ ok: false, error: '当前版本号已是最新，无需更新' });
            }
            // 再确认一次(防止状态过期后 suggested 与当前版本对不上)
            const suggestion = resolveVersionSuggestion(getRuntimeConfig().clientVersion, { res_version: state.remoteDate });
            if (!suggestion.outdated || !suggestion.suggested) {
                return res.json({ ok: false, error: '当前版本号已是最新，无需更新' });
            }
            const saved = store.setSystemConfig({
                ...(store.getSystemConfig() || {}),
                clientVersion: suggestion.suggested,
            });
            updateRuntimeConfig(saved);
            if (provider && typeof provider.syncSystemConfigToWorkers === 'function') provider.syncSystemConfigToWorkers();
            res.json({
                ok: true,
                data: {
                    saved,
                    current: getRuntimeConfig(),
                    // 提示前端: 版本号变了需要重连才生效, 且仍是试探
                    needsReconnect: true,
                    tentative: true,
                },
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 保存系统配置
    app.post('/api/admin/system-config', authRequired, adminRequired, (req, res) => {
        try {
            const { serverUrl, clientVersion, platform, os, activityHeFeng, activityQingNiang, activityQianXing, activityYuLuoChengShi, activityGongYiXiaoHongHua, activityMengChong, activityMilkTea, activityMaple, activityMuge } = req.body || {};
            const newConfig = { serverUrl, clientVersion, platform, os, activityHeFeng, activityQingNiang, activityQianXing, activityYuLuoChengShi, activityGongYiXiaoHongHua, activityMengChong, activityMilkTea, activityMaple, activityMuge };
            const saved = store.setSystemConfig(newConfig);
            updateRuntimeConfig(saved);
            // worker 是独立进程: 不下发它们还按默认版本号/serverUrl 登录(2026-12-08 版本警告刷屏)
            if (provider && typeof provider.syncSystemConfigToWorkers === 'function') provider.syncSystemConfigToWorkers();
            const current = getRuntimeConfig();
            res.json({ ok: true, data: { saved, current } });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 重置系统配置为默认值
    app.post('/api/admin/system-config/reset', authRequired, adminRequired, (req, res) => {
        try {
            const defaultConfig = getDefaultSystemConfig();
            store.setSystemConfig(defaultConfig);
            updateRuntimeConfig(defaultConfig);
            if (provider && typeof provider.syncSystemConfigToWorkers === 'function') provider.syncSystemConfigToWorkers();
            const current = getRuntimeConfig();
            res.json({ ok: true, data: { saved: defaultConfig, current } });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ qcby 自动取码配置 API（仅管理员） ============

    // 获取 qcby 自动取码配置
    app.get('/api/admin/qcby-config', authRequired, adminRequired, (req, res) => {
        try {
            const config = readQcbyCodeConfigForUI();
            res.json({ ok: true, data: config });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 保存 qcby 自动取码配置（落盘后热重载调度器，免重启立即生效）
    app.post('/api/admin/qcby-config', authRequired, adminRequired, (req, res) => {
        try {
            const saved = saveQcbyCodeConfig(req.body || {});
            let reload = { ok: false, reason: 'reload_not_supported' };
            if (provider && typeof provider.reloadQcbyScheduler === 'function') {
                reload = provider.reloadQcbyScheduler();
            }
            res.json({ ok: true, data: saved, reload });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 保存当前配置并只为指定账号立即取码，其他账号不触发启动取码
    app.post('/api/admin/qcby-config/accounts/:accountId/refresh', authRequired, adminRequired, async (req, res) => {
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId) {
            return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        }
        try {
            const saved = saveQcbyCodeConfig(req.body || {});
            if (!saved.accounts.some(item => item.accountId === accountId)) {
                return res.status(400).json({ ok: false, error: '该账号尚未绑定 qcby 取码身份' });
            }

            let reload = { ok: false, reason: 'reload_not_supported' };
            if (provider && typeof provider.reloadQcbyScheduler === 'function') {
                reload = provider.reloadQcbyScheduler({ triggerStartupRefresh: false });
            }
            if (!reload.ok) {
                return res.status(500).json({ ok: false, error: reload.reason || '取码调度器热更新失败', reload });
            }

            let refresh = { ok: false, reason: 'refresh_not_supported' };
            if (provider && typeof provider.refreshQcbyAccount === 'function') {
                refresh = await provider.refreshQcbyAccount(accountId);
            }
            const reasonText = refresh.ok ? '' : ({
                no_mapping: '该账号尚未绑定 qcby 取码身份',
                missing_base_url: '缺少 qcby 服务地址',
                missing_appid: '缺少 appid',
                missing_wxid: '缺少 wxid',
                missing_ref: '缺少 ref',
                in_progress: '该账号正在取码，请稍后再试',
                refresh_unavailable: '运行器暂不可用',
                scheduler_unavailable: '取码调度器尚未初始化',
            }[refresh.reason] || refresh.reason || '取码失败');
            res.json({ ok: refresh.ok, data: saved, reload, refresh, error: reasonText });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ 卡密管理 API（仅管理员） ============

    // 获取所有卡密
    app.get('/api/admin/cards', authRequired, adminRequired, (req, res) => {
        try {
            const cards = userStore.getAllCards();
            res.json({ ok: true, data: cards });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 创建卡密
    app.post('/api/admin/cards', authRequired, adminRequired, (req, res) => {
        try {
            const { description, days, count, type } = req.body || {};
            if (!description || days === undefined) {
                return res.status(400).json({ ok: false, error: '请提供描述和天数' });
            }
            
            const cardType = type === 'quota' ? 'quota' : 'time';
            
            // 批量创建
            if (count && Number.parseInt(count, 10) > 1) {
                const cards = userStore.createCardsBatch(description, days, count, cardType);
                return res.json({ ok: true, data: cards, batch: true, count: cards.length });
            }
            
            const card = userStore.createCard(description, days, cardType);
            res.json({ ok: true, data: card });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 批量删除卡密（必须放在 /:code 路由之前，避免被当作 code 参数）
    app.post('/api/admin/cards/batch-delete', authRequired, adminRequired, (req, res) => {
        try {
            const { codes } = req.body || {};
            if (!Array.isArray(codes) || codes.length === 0) {
                return res.status(400).json({ ok: false, error: '请提供要删除的卡密列表' });
            }
            const result = userStore.deleteCardsBatch(codes);
            res.json(result);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 更新卡密
    app.post('/api/admin/cards/:code', authRequired, adminRequired, (req, res) => {
        try {
            const { code } = req.params;
            const updates = req.body || {};
            const card = userStore.updateCard(code, updates);
            if (!card) {
                return res.status(404).json({ ok: false, error: '卡密不存在' });
            }
            res.json({ ok: true, data: card });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 删除卡密
    app.delete('/api/admin/cards/:code', authRequired, adminRequired, (req, res) => {
        try {
            const { code } = req.params;
            const ok = userStore.deleteCard(code);
            if (!ok) {
                return res.status(404).json({ ok: false, error: '卡密不存在' });
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ 卡密领取功能 API ============
    // 获取卡密领取功能状态
    
    // ============ 活动功能 API 管理接口 ============
    app.get('/api/activities/status', (req, res) => {
        try {
            const status = store.getActivityStatus();
            res.json({ ok: true, ...status });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.get('/api/card-claim/status', (req, res) => {
        try {
            const status = userStore.getCardClaimStatus();
            res.json({ ok: true, enabled: status.enabled });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 设置卡密领取功能状态（仅管理员）
    app.post('/api/admin/card-claim/status', authRequired, adminRequired, (req, res) => {
        try {
            const { enabled } = req.body;
            const status = userStore.setCardClaimStatus(enabled);
            res.json({ ok: true, enabled: status.enabled });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 用户领取卡密
    app.post('/api/card-claim/claim', (req, res) => {
        try {
            const ua = req.headers['user-agent'] || '';
            const username = req.body?.username || null;
            
            // 清理过期记录
            userStore.clearExpiredClaimRecords();
            
            const result = userStore.claimCardByUA(ua, username);
            
            if (!result.ok) {
                const response = { ok: false, error: result.error };
                if (result.remainingMs) {
                    response.remainingMs = result.remainingMs;
                }
                return res.status(400).json(response);
            }
            
            res.json({
                ok: true,
                cardCode: result.cardCode,
                days: result.days,
                description: result.description
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 获取卡密领取记录（仅管理员）
    app.get('/api/admin/card-claim/records', authRequired, adminRequired, (req, res) => {
        try {
            const records = userStore.getCardClaimRecords();
            res.json({ ok: true, data: records });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // ============ 用户管理 API（仅管理员） ============
    // 获取所有用户
    app.get('/api/admin/users', authRequired, adminRequired, (req, res) => {
        try {
            const users = userStore.getAllUsers();
            res.json({ ok: true, data: users });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 获取所有用户（带密码，仅管理员）
    app.get('/api/admin/users-with-password', authRequired, adminRequired, (req, res) => {
        try {
            const users = userStore.getAllUsersWithPassword();
            res.json({ ok: true, data: users });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 更新用户
    app.post('/api/admin/users/:username', authRequired, adminRequired, (req, res) => {
        try {
            const { username } = req.params;
            const updates = req.body || {};
            const user = userStore.updateUser(username, updates);
            if (!user) {
                return res.status(404).json({ ok: false, error: '用户不存在' });
            }
            res.json({ ok: true, data: user });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 编辑用户（管理员编辑用户信息）
    app.post('/api/admin/users/:username/edit', authRequired, adminRequired, (req, res) => {
        try {
            const { username } = req.params;
            const { newUsername, password, accountLimit, expiresAt, isPermanent } = req.body || {};
            
            const result = userStore.editUser(username, {
                newUsername,
                password,
                accountLimit,
                expiresAt,
                isPermanent
            });
            
            if (!result.ok) {
                return res.status(400).json(result);
            }

            // 更新该用户所有会话中的信息
            for (const [token, user] of tokenUserMap.entries()) {
                if (user.username === username || user.username === newUsername) {
                    user.username = result.user.username;
                    user.card = result.user.card;
                    user.accountLimit = result.user.accountLimit;
                    tokenUserMap.set(token, user);
                }
            }

            res.json({ ok: true, data: result.user });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 删除用户
    app.delete('/api/admin/users/:username', authRequired, adminRequired, (req, res) => {
        try {
            const { username } = req.params;
            const currentUser = req.currentUser;

            // 不能删除自己
            if (currentUser && currentUser.username === username) {
                return res.status(400).json({ ok: false, error: '不能删除自己的账号' });
            }

            // 管理员可以删除其他管理员
            const result = userStore.deleteUser(username, true);
            if (!result.ok) {
                return res.status(400).json(result);
            }
            // 强制下线该用户的所有会话
            for (const [token, user] of tokenUserMap.entries()) {
                if (user.username === username) {
                    tokens.delete(token);
                    scheduleSaveTokens();
                    tokenUserMap.delete(token);
                    if (io) {
                        for (const socket of io.sockets.sockets.values()) {
                            if (String(socket.data.adminToken || '') === String(token)) {
                                socket.disconnect(true);
                            }
                        }
                    }
                }
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 管理员为用户续费
    app.post('/api/admin/users/:username/renew', authRequired, adminRequired, (req, res) => {
        try {
            const { username } = req.params;
            const { cardCode } = req.body || {};

            if (!cardCode) {
                return res.status(400).json({ ok: false, error: '请提供卡密' });
            }

            const result = userStore.renewUser(username, cardCode);
            if (!result.ok) {
                return res.status(400).json(result);
            }

            // 更新该用户所有会话中的卡密信息
            for (const [token, user] of tokenUserMap.entries()) {
                if (user.username === username) {
                    user.card = result.card;
                    user.accountLimit = result.accountLimit;
                    tokenUserMap.set(token, user);
                }
            }

            res.json({ ok: true, data: { card: result.card, accountLimit: result.accountLimit, cardType: result.cardType } });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 获取当前登录用户信息
    app.get('/api/user/me', authRequired, (req, res) => {
        try {
            const user = req.currentUser;
            if (!user) {
                return res.status(401).json({ ok: false, error: '未登录' });
            }
            res.json({
                ok: true,
                data: {
                    username: user.username,
                    role: user.role,
                    card: user.card,
                    accountLimit: user.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT || 2
                }
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 账号管理
    app.get('/api/accounts', (req, res) => {
        try {
            const currentUser = req.currentUser;
            let data;

            if (currentUser) {
                // 管理员可以看到所有账号，普通用户只能看到自己的账号
                const allAccounts = provider.getAccounts();
                if (currentUser.role === 'admin') {
                    data = allAccounts;
                } else {
                    data = {
                        ...allAccounts,
                        accounts: allAccounts.accounts.filter(a => a.username === currentUser.username)
                    };
                }
            } else {
                // 未登录用户返回空列表
                data = { accounts: [], nextId: 1 };
            }

            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 更新账号备注（兼容旧接口）
    app.post('/api/account/remark', (req, res) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const rawRef = body.id || body.accountId || body.uin || req.headers['x-account-id'];
            const accountList = getAccountList();
            const target = findAccountByRef(accountList, rawRef);
            if (!target || !target.id) {
                return res.status(404).json({ ok: false, error: 'Account not found' });
            }

            const remark = String(body.remark !== undefined ? body.remark : body.name || '').trim();
            if (!remark) {
                return res.status(400).json({ ok: false, error: 'Missing remark' });
            }

            const accountId = String(target.id);
            // 改备注也是写操作, 必须校验这个账号是否归当前用户
            if (!checkAccountAccess(req, accountId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }
            const data = addOrUpdateAccount({ id: accountId, name: remark });
            if (provider && typeof provider.setRuntimeAccountName === 'function') {
                provider.setRuntimeAccountName(accountId, remark);
            }
            if (provider && provider.addAccountLog) {
                provider.addAccountLog('update', `更新账号备注: ${remark}`, accountId, remark);
            }
            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/accounts', (req, res) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const currentUser = req.currentUser;
            const isUpdate = !!body.id;

            // 检查权限：普通用户只能更新自己的账号
            if (isUpdate && currentUser && currentUser.role !== 'admin') {
                if (!checkAccountAccess(req, resolveAccId(body.id))) {
                    return res.status(403).json({ ok: false, error: '无权访问此账号' });
                }
            }

            // 检查额度：新增账号时检查用户额度限制
            if (!isUpdate && currentUser && currentUser.role !== 'admin') {
                const userAccounts = getAccountList(currentUser.username);
                const currentCount = userAccounts.length;
                const accountLimit = currentUser.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT || 2;
                
                if (currentCount >= accountLimit) {
                    return res.status(403).json({ 
                        ok: false, 
                        error: `账号数量已达上限（${accountLimit}个），请购买额度卡密增加额度` 
                    });
                }
            }

            const resolvedUpdateId = isUpdate ? resolveAccId(body.id) : '';
            const payload = isUpdate ? { ...body, id: resolvedUpdateId || String(body.id) } : body;
            let wasRunning = false;
            if (isUpdate && provider.isAccountRunning) {
                wasRunning = provider.isAccountRunning(payload.id);
            }

            // 检查是否仅修改了备注信息
            let onlyRemarkChanged = false;
            if (isUpdate) {
                const oldAccounts = provider.getAccounts();
                const oldAccount = oldAccounts.accounts.find(a => a.id === payload.id);
                if (oldAccount) {
                    // 检查 payload 中是否只包含 id 和 name 字段
                    const payloadKeys = Object.keys(payload);
                    const onlyIdAndName = payloadKeys.length === 2 && payloadKeys.includes('id') && payloadKeys.includes('name');
                    if (onlyIdAndName) {
                        onlyRemarkChanged = true;
                    }
                }
            }

            // 如果是新增账号，自动关联当前用户
            if (!isUpdate && currentUser) {
                payload.username = currentUser.username;
            }

            const data = addOrUpdateAccount(payload);
            if (provider.addAccountLog) {
                const accountId = isUpdate ? String(payload.id) : String((data.accounts[data.accounts.length - 1] || {}).id || '');
                const accountName = payload.name || '';
                provider.addAccountLog(
                    isUpdate ? 'update' : 'add',
                    isUpdate ? `更新账号: ${accountName || accountId}` : `添加账号: ${accountName || accountId}`,
                    accountId,
                    accountName
                );
            }
            // 如果是新增，自动启动
            if (!isUpdate) {
                const newAcc = data.accounts[data.accounts.length - 1];
                if (newAcc) provider.startAccount(newAcc.id);
            } else if (wasRunning && !onlyRemarkChanged) {
                // 如果是更新，且之前在运行，且不是仅修改备注，则重启
                provider.restartAccount(payload.id);
            }
            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.delete('/api/accounts/:id', (req, res) => {
        try {
            const resolvedId = resolveAccId(req.params.id) || String(req.params.id || '');

            // 检查权限
            if (!checkAccountAccess(req, resolvedId)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
            }

            const before = provider.getAccounts();
            const target = findAccountByRef(before.accounts || [], req.params.id);
            provider.stopAccount(resolvedId);
            const data = deleteAccount(resolvedId);
            if (provider.addAccountLog) {
                provider.addAccountLog('delete', `删除账号: ${(target && target.name) || req.params.id}`, resolvedId, target ? target.name : '');
            }
            res.json({ ok: true, data });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 账号日志
    app.get('/api/account-logs', (req, res) => {
        try {
            const limit = Number.parseInt(req.query.limit) || 100;
            const currentUser = req.currentUser;

            let list = provider.getAccountLogs ? provider.getAccountLogs(limit) : [];
            if (!Array.isArray(list)) list = [];

            const requestedAccountRaw = String(req.get('x-account-id') || req.query.accountId || '').trim();
            if (requestedAccountRaw && requestedAccountRaw !== 'all') {
                const requestedAccountId = resolveAccId(requestedAccountRaw) || requestedAccountRaw;
                list = list.filter(log => String(log.accountId || log.id || '') === String(requestedAccountId));
            }

            // 所有用户（包括管理员）只能看到自己账号的操作日志
            if (currentUser) {
                const accessibleIds = getAccessibleAccountIds(req);
                list = list.filter(log => {
                    const logAccountId = log.accountId || log.id;
                    return accessibleIds.includes(logAccountId);
                });
            }

            // 与当前 web 前端保持一致：直接返回数组
            res.json(list);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // API: 日志
    app.get('/api/logs', (req, res) => {
        const queryAccountIdRaw = (req.query.accountId || '').toString().trim();
        const id = queryAccountIdRaw ? (queryAccountIdRaw === 'all' ? '' : resolveAccId(queryAccountIdRaw)) : getAccId(req);
        const currentUser = req.currentUser;

        // 必须登录才能查看日志
        if (!currentUser) {
            return res.status(401).json({ ok: false, error: '未登录' });
        }

        // 如果指定了账号ID，检查权限
        if (id && !checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        // 如果没有指定账号ID，获取当前用户可访问的所有账号的日志
        if (!id) {
            // 所有用户（包括管理员）只能获取自己可访问账号的日志
            const accessibleIds = getAccessibleAccountIds(req);
            const allLogs = [];
            const options = {
                limit: Number.parseInt(req.query.limit) || 100,
                tag: req.query.tag || '',
                module: req.query.module || '',
                event: req.query.event || '',
                keyword: req.query.keyword || '',
                level: req.query.level || '',
                isWarn: req.query.isWarn,
                timeFrom: req.query.timeFrom || '',
                timeTo: req.query.timeTo || '',
            };

            // 获取每个可访问账号的日志
            for (const accId of accessibleIds) {
                const logs = provider.getLogs(accId, options);
                if (Array.isArray(logs)) {
                    allLogs.push(...logs);
                }
            }

            // 按时间排序并限制数量
            const logTime = (entry) => Number(entry && entry.ts) || Date.parse(String((entry && entry.time) || '')) || 0;
            allLogs.sort((a, b) => logTime(b) - logTime(a));
            const limitedLogs = allLogs.slice(0, options.limit);

            return res.json({ ok: true, data: limitedLogs });
        }

        // 指定了账号ID且通过权限检查，返回该账号的日志
        const options = {
            limit: Number.parseInt(req.query.limit) || 100,
            tag: req.query.tag || '',
            module: req.query.module || '',
            event: req.query.event || '',
            keyword: req.query.keyword || '',
            level: req.query.level || '',
            isWarn: req.query.isWarn,
            timeFrom: req.query.timeFrom || '',
            timeTo: req.query.timeTo || '',
        };
        const list = provider.getLogs(id, options);
        res.json({ ok: true, data: list });
    });

    // API: 清空当前账号运行日志
    app.delete('/api/logs', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        // 检查权限
        if (!checkAccountAccess(req, id)) {
            return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }

        try {
            const data = provider.clearLogs(id);

            if (io && provider && typeof provider.getLogs === 'function') {
                const accountLogs = provider.getLogs(id, { limit: 100 });
                io.to(`account:${id}`).emit('logs:snapshot', {
                    accountId: id,
                    logs: Array.isArray(accountLogs) ? accountLogs : [],
                });

                const allLogs = provider.getLogs('', { limit: 100 });
                io.to('account:all').emit('logs:snapshot', {
                    accountId: 'all',
                    logs: Array.isArray(allLogs) ? allLogs : [],
                });
            }

            res.json({ ok: true, data });
        } catch (e) {
            handleApiError(res, e);
        }
    });

    // ============ Mall (商域) API ============
    app.get('/api/mall/goods', withAccount((accountId, req) => {
        const slotType = req.query.slotType ? Number(req.query.slotType) : undefined;
        // scene=farm|ranch: 牧场商城是独立的 slot 6/7(请求体 #3=2), 与农场 slot 1/5 分开拉
        const scene = req.query.scene ? String(req.query.scene) : '';
        return provider.getMallCatalog(accountId, slotType, scene);
    }, { softErrors: false }));

    app.post('/api/mall/purchase', withAccount((accountId, req) => {
        const { goodsId, count, slotType, source, shopId } = req.body || {};
        return provider.purchaseMallGoods(accountId, goodsId, count, slotType, source, shopId);
    }, { softErrors: false }));

    
    // ============ Pet (宠物) API ============
    app.post('/api/pet/activate', withAccount((accountId, req) => {
        const { dogTypeId } = req.body || {};
        return provider.activateDog(accountId, dogTypeId);
    }));
    app.post('/api/pet/feed', withAccount((accountId, req) => {
        const { itemId, count } = req.body || {};
        return provider.feedDog(accountId, itemId, count || 1);
    }));
    app.get('/api/pet/status', withAccount((accountId, req) => {
        const friendGid = req.query.friendGid || 0;
        return provider.getDogStatus(accountId, Number(friendGid));
    }));

    // ============ 宠物增强 API（参考完整功能） ============

    // API: 获取宠物列表（所有狗类型）
    app.get('/api/pet/list', withAccount(accountId => provider.getPetList(accountId)));

    // API: 上阵狗
    app.post('/api/pet/deploy', withAccount((accountId, req) => {
        const { dogTypeId } = req.body || {};
        return provider.deployDog(accountId, dogTypeId);
    }));

    // API: 收起狗
    app.post('/api/pet/recall', withAccount(accountId => provider.withdrawDog(accountId)));

    // API: 狗粮列表
    app.get('/api/pet/food-list', withAccount(accountId => provider.getDogFoodList(accountId)));

    // API: 守护日志
    app.get('/api/pet/guard-logs', withAccount((accountId, req) => {
        const page = Number.parseInt(req.query.page) || 1;
        const pageSize = Number.parseInt(req.query.pageSize) || 10;
        return provider.getGuardLogs(accountId, page, pageSize);
    }));

    // API: 护主奖励状态
    app.get('/api/pet/rewards', withAccount(accountId => provider.getGuardReward(accountId)));

    // API: 领取护主奖励
    app.post('/api/pet/rewards/claim', withAccount(accountId => provider.claimGuardReward(accountId)));

    // API: 资本模式配置
    app.get('/api/pet/capital-mode', withAccount(accountId => provider.getCapitalMode(accountId)));

    // API: 保存资本模式
    app.post('/api/pet/capital-mode/save', withAccount((accountId, req) => provider.setCapitalMode(accountId, req.body)));
// ============ Activity (活动) API ============
    app.get('/api/activity/overview', withAccount((accountId, req) => provider.getActivityOverview({ ...req.query, activityName: req.query.name }), { softErrors: false }));
    // 「牧歌初启」完成情况(只读)
    app.get('/api/activity/muge', withAccount(accountId => provider.getMugeOverview(accountId), { softErrors: true }));
    // 「牧歌初启」手动领取
    // ⚠ accountId 必须传给 provider —— 之前只传 req.body, resolveAccountRefId({}) 为空,
    //   永远报"账号未运行"(2026-11-21 用户实测)
    app.post('/api/activity/muge/claim', withAccount((accountId, req) => provider.claimMugeActivity(accountId, req.body || {}), { softErrors: true }));
    // 红包: 每日福利, 自动任务里已默认领; 这里给面板一个手动补领/查看入口
    app.get('/api/red-packet/state', withAccount(accountId => provider.getRedPacketState(accountId), { softErrors: true }));
    app.post('/api/red-packet/claim', withAccount(accountId => provider.claimDailyRedPacket(accountId), { softErrors: true }));

    app.post('/api/activity/draw', withAccount((accountId, req) => provider.drawActivityLottery(req.body || {}), { softErrors: false }));

    app.post('/api/activity/brew', withAccount((accountId, req) => provider.performQingniangBrew(req.body || {}), { softErrors: false }));

    app.post('/api/activity/brew/fine', withAccount((accountId, req) => provider.performQingniangBrew({ ...req.body, mode: 'fine' }), { softErrors: false }));


    app.post('/api/activity/brew/sell', withAccount((accountId, req) => provider.sellQingniangBrew(req.body || {}), { softErrors: false }));

    app.post('/api/activity/brew/share-sell', withAccount((accountId, req) => provider.shareSellQingniangBrew(req.body || {}), { softErrors: false }));

    app.post('/api/activity/battle-pass/claim', withAccount((accountId, req) => provider.claimActivityBattlePass(req.body || {}), { softErrors: false }));

    app.post('/api/activity/tasks/claim', withAccount((accountId, req) => provider.claimActivityTasks(req.body || {}), { softErrors: false }));

    app.post('/api/activity/daily-signin/claim', withAccount((accountId, req) => provider.claimActivityDailySignin(req.body || {}), { softErrors: false }));

    app.post('/api/activity/exchange', withAccount((_accountId, req) => provider.exchangeActivityGoods(req.body || {}), { softErrors: false }));

    app.get('/api/activity/star', withAccount((_accountId, _req) => provider.getStarActivity(), { softErrors: false }));

    app.post('/api/activity/star/exchange', withAccount((_accountId, req) => provider.exchangeStarGoods(req.body || {}), { softErrors: false }));

    // ===== 夺宝(抢宝) API =====
    // 列出可夺宝藏(不传 gid = 遍历所有好友)
    app.get('/api/treasure/targets', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const gid = req.query.gid ? Number(req.query.gid) : 0;
            const data = await provider.getTreasureTargets(id, gid ? { gid } : {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 我的挑战书数量
    app.get('/api/treasure/books', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getTreasureBooks(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 我的夺宝状态
    app.get('/api/treasure/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.getTreasureMyStatus(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 秋祈良愿(新活动) =====
    app.get('/api/activity/autumn-wish/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getAutumnWishStatus(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/activity/autumn-wish/claim', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.claimAutumnWish(id, { force: true }) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 看广告礼包: 查额度 / 跳过广告直接领
    app.get('/api/mall/ad-gift/quota', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getAdGiftQuota(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/mall/ad-gift/claim', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.claimAdGift(id, { force: true }) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 口令码(2026-12-04): 状态 / 手动兑换一次 =====
    app.get('/api/gift-code/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getGiftCodeStatus(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/gift-code/redeem', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.redeemGiftCodes(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 稀有商店(2026-12-04 抓包: shop_type=8, 每周一 00:00 重置) =====
    app.get('/api/refresh-shop/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getRefreshShopStatus(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/refresh-shop/run', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.runRefreshShop(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ===== 奶茶热销中(2026-10-15 新活动) =====
    const milkTeaRoute = (path, fn) => {
        app.post(path, async (req, res) => {
            const id = getAccId(req);
            if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
            if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
            try { res.json({ ok: true, data: await fn(id, req.body || {}) }); }
            catch (e) { res.json({ ok: false, error: e.message }); }
        });
    };
    app.get('/api/activity/milk-tea/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getMilkTeaStatus(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    // ===== 以薯换福(2026-11-25 新活动) =====
    const mapleRoute = (method, path, fn) => {
        app[method](path, async (req, res) => {
            const id = getAccId(req);
            if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
            if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
            try { res.json({ ok: true, data: await fn(id, req.body || {}) }); }
            catch (e) { res.json({ ok: false, error: e.message }); }
        });
    };
    // ⚠ 临时调试路由(2026-12-01 蜜薯摊 1034184 排查): 任意 RPC 直发, 排查完删掉
    app.post('/api/debug/rpc', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.debugWorkerRpc(id, req.body || {}) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    mapleRoute('get', '/api/activity/maple', (id) => provider.getMapleOverview(id));
    mapleRoute('get', '/api/activity/maple/stalls', (id) => provider.probeMapleStalls(id, {}));
    app.get('/api/activity/maple/stall/:gid', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.probeMapleStall(id, { gid: Number(req.params.gid) || 0 }) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    mapleRoute('post', '/api/activity/maple/claim-seed', (id) => provider.claimMapleSeed(id));
    // 分享暴击: 上报「分享收购价」(ReportShare share_type=28 scene=2017), 每日首次触发涨价
    mapleRoute('post', '/api/activity/maple/share-crit', (id) => provider.reportMapleShare(id));
    // 蜜薯出售记录: 卖了多少钱 / 单价多少 / 卖给谁(按账号持久化)
    app.get('/api/activity/maple/sell-records', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const limit = Math.min(Math.max(Number.parseInt(req.query.limit) || 50, 1), 500);
        const offset = Math.max(Number.parseInt(req.query.offset) || 0, 0);
        try { res.json({ ok: true, data: await provider.listMapleSellRecords(id, { limit, offset }) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    app.delete('/api/activity/maple/sell-records', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.clearMapleSellRecords(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    mapleRoute('post', '/api/activity/maple/sell', (id, body) => provider.sellMaplePotato(id, { count: Number(body.count) || 0, targetGid: Number(body.targetGid) || 0 }));
    mapleRoute('post', '/api/activity/maple/exchange', (id, body) => provider.exchangeMaple(id, { slot: Number(body.slot) || 0, count: Number(body.count) || 1 }));
    mapleRoute('post', '/api/activity/maple/run-auto', (id) => provider.runMapleAuto(id));
    // ===== 跨号卖薯(2026-12-06): 分享我的摊位卡片 + 其他号卖到指定账号 =====
    mapleRoute('post', '/api/activity/maple/share-card', (id) => provider.publishMapleShareCard(id));
    mapleRoute('get', '/api/activity/maple/share-cards', (id) => provider.listMapleShareCards(id));
    mapleRoute('post', '/api/activity/maple/sell-to', (id, body) => provider.sellMapleTo(id, { gid: Number(body.gid) || 0, count: Number(body.count) || 0 }));
    mapleRoute('post', '/api/activity/maple/sell-target', (id, body) => provider.setMapleSellTarget(id, { gid: Number(body.gid) || Number(body.targetGid) || 0 }));
    // 调试探针: 探任意活动组的 Operate cmd(找兑换商品 itemId 等), POST {group, cmds?}
    app.post('/api/activity/maple/probe-group', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const body = req.body || {};
            const cmds = Array.isArray(body.cmds) ? body.cmds.map(Number).filter((n) => n > 0) : undefined;
            const r = await provider.probeMapleShopGroup(id, { group: Number(body.group) || 0, cmds, payload: body.payload || null });
            res.json({ ok: true, data: r });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });
    app.get('/api/activity/milk-tea/work', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getMilkTeaWork(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    // 雇佣白名单读写(页面上的"可选好友"): 直接走 store + saveSettings, 不必经 worker
    app.get('/api/activity/milk-tea/hire-config', (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const cfg = (typeof store.getMilkTeaConfig === 'function')
                ? store.getMilkTeaConfig(id)
                : { hireGids: [], autoHire: false, hireDuration: 1, autoTask: false };
            const hireDuration = store.normalizeMilkTeaHireDuration(cfg.hireDuration);
            res.json({ ok: true, data: {
                hireGids: cfg.hireGids || [],
                autoHire: !!cfg.autoHire,
                autoTask: !!cfg.autoTask,
                autoInteract: !!cfg.autoInteract,
                milkTeaHireDuration: hireDuration,
                hireDuration,
                interactType: cfg.interactType || 2,
                storeName: cfg.storeName || '奶茶小铺',
                autoBuySeed: !!cfg.autoBuySeed,
                seedBuyCount: cfg.seedBuyCount || 1,
            } });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/activity/milk-tea/hire-config', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const body = req.body || {};
        try {
            const rawHireDuration = body.milkTeaHireDuration !== undefined
                ? body.milkTeaHireDuration
                : body.hireDuration;
            const hireDuration = rawHireDuration !== undefined
                ? store.normalizeMilkTeaHireDuration(rawHireDuration)
                : undefined;
            await provider.saveSettings(id, {
                milkTeaHireGids: Array.isArray(body.hireGids) ? body.hireGids : undefined,
                milkTeaAutoHire: typeof body.autoHire === 'boolean' ? body.autoHire : undefined,
                milkTeaAutoTask: typeof body.autoTask === 'boolean' ? body.autoTask : undefined,
                milkTeaAutoInteract: typeof body.autoInteract === 'boolean' ? body.autoInteract : undefined,
                milkTeaInteractType: body.interactType !== undefined ? body.interactType : undefined,
                milkTeaStoreName: typeof body.storeName === 'string' ? body.storeName : undefined,
                milkTeaAutoBuySeed: typeof body.autoBuySeed === 'boolean' ? body.autoBuySeed : undefined,
                milkTeaSeedBuyCount: body.seedBuyCount !== undefined ? body.seedBuyCount : undefined,
                milkTeaHireDuration: hireDuration,
            });
            const savedCfg = (typeof store.getMilkTeaConfig === 'function')
                ? store.getMilkTeaConfig(id)
                : {};
            const savedHireDuration = store.normalizeMilkTeaHireDuration(savedCfg.hireDuration ?? hireDuration);
            res.json({ ok: true, data: {
                hireGids: savedCfg.hireGids || [],
                autoHire: !!savedCfg.autoHire,
                autoTask: !!savedCfg.autoTask,
                autoInteract: !!savedCfg.autoInteract,
                milkTeaHireDuration: savedHireDuration,
                hireDuration: savedHireDuration,
                interactType: savedCfg.interactType || 2,
                storeName: savedCfg.storeName || '奶茶小铺',
                autoBuySeed: !!savedCfg.autoBuySeed,
                seedBuyCount: savedCfg.seedBuyCount || 1,
            } });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.get('/api/activity/milk-tea/friends', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getMilkTeaFriends(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    app.get('/api/activity/milk-tea/shop', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getMilkTeaShop(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    app.get('/api/activity/milk-tea/tasks', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getMilkTeaTasks(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });
    app.get('/api/activity/milk-tea/rankings', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const page = Number(req.query && req.query.page) || 1;
            res.json({ ok: true, data: await provider.getMilkTeaStoreRankings(id, { page }) });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });
    milkTeaRoute('/api/activity/milk-tea/cashier', (id) => provider.claimMilkTeaCashier(id));
    milkTeaRoute('/api/activity/milk-tea/wage', (id) => provider.claimMilkTeaWage(id));
    milkTeaRoute('/api/activity/milk-tea/craft', (id, body) => provider.craftMilkTea(id, { limit: body.limit, all: body.all, perBatch: body.perBatch }));
    milkTeaRoute('/api/activity/milk-tea/speaker', (id) => provider.useMilkTeaSpeaker(id));
    milkTeaRoute('/api/activity/milk-tea/open', (id) => provider.openMilkTeaStore(id));
    milkTeaRoute('/api/activity/milk-tea/hire', (id, body) => provider.hireMilkTea(id, { friendGid: body.friendGid, duration: body.duration }));
    milkTeaRoute('/api/activity/milk-tea/interact', (id, body) => provider.interactMilkTea(id, { type: body.type }));
    milkTeaRoute('/api/activity/milk-tea/sales-record', (id, body) => provider.getMilkTeaSalesRecord(id, { day: body && body.day }));
    milkTeaRoute('/api/activity/milk-tea/upgrade-store', (id) => provider.upgradeMilkTeaStore(id));
    milkTeaRoute('/api/activity/milk-tea/upgrade-info', (id) => provider.getMilkTeaUpgrade(id));
    milkTeaRoute('/api/activity/milk-tea/sales', (id) => provider.getMilkTeaSales(id));
    milkTeaRoute('/api/activity/milk-tea/employees', (id) => provider.getMilkTeaEmployees(id));
    milkTeaRoute('/api/activity/milk-tea/hire-all', (id, body) => provider.hireMilkTeaAll(id, { hireGids: body.hireGids, limit: body.limit, duration: body.duration }));
    milkTeaRoute('/api/activity/milk-tea/on-duty', (id) => provider.getMilkTeaOnDuty(id));
    milkTeaRoute('/api/activity/milk-tea/cashier-detail', (id) => provider.getMilkTeaCashierDetail(id));
    milkTeaRoute('/api/activity/milk-tea/hire-auto', (id, body) => provider.hireMilkTeaAuto(id, { hireGids: body.hireGids, duration: body.duration }));
    milkTeaRoute('/api/activity/milk-tea/claim-task', (id, body) => provider.claimMilkTeaTask(id, { taskId: body.taskId }));
    milkTeaRoute('/api/activity/milk-tea/buy', (id, body) => provider.buyMilkTeaGoods(id, { goodsId: body.goodsId, count: body.count }));

    // 快乐不独享: 查状态 / 立即跑一次
    app.get('/api/activity/happy-share/status', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.getHappyShareStatus(id) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/activity/happy-share/run', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try { res.json({ ok: true, data: await provider.runHappyShare(id, { force: true }) }); }
        catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/activity/firework', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const b = req.body || {};
        try {
            const data = await provider.useFirework(id, { mode: b.mode, friendGid: b.friendGid, itemId: b.itemId });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 立即购买中级挑战书(手动; force=true 时不受"当天已买满"限制, 但受游戏每日限购约束)
    app.post('/api/mall/buy-books', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const body = req.body || {};
        try {
            const data = await provider.buyChallengeBooks(id, {
                force: body.force !== false,
                count: body.count,
            });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ============ 典藏室(藏品展示) ============
    // 典藏室概览: 服务端 GetCollections(藏品/星级/展示位/评分) + 背包展台 + 可升星库存
    app.get('/api/collection/overview', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const probe = String(req.query.probe || '1') !== '0';
            const data = await provider.getCollectionOverview(id, { probe });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 典藏室: 跑一次日常(展示 → 升星 → 领评分奖励)
    app.post('/api/collection/run', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runCollectionTasks(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 手动升星(消耗背包里的同名精灵)
    app.post('/api/collection/upgrade', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.upgradeCollection(id, { itemId: req.body && req.body.itemId });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 切换展示位(itemId=0 清空)
    app.post('/api/collection/display', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.switchCollectionDisplay(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 领取评分奖励
    app.post('/api/collection/claim-reward', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.claimCollectionReward(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // ============ 限时礼包(藏品礼包) ============
    // 立即按服务端限购买满 + 买完开包
    app.post('/api/mall/buy-limited-packs', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.buyLimitedPacks(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 领取护送结算奖励 (cmd=45; 护送结束后的宝藏资金要主动领)
    app.post('/api/treasure/claim-settlement', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.checkAndClaimEscortSettlement(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 抢夺记录(成功/失败 + 获得的奖励, 按账号持久化)
    app.get('/api/treasure/records', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const limit = Math.min(Math.max(Number.parseInt(req.query.limit) || 50, 1), 300);
        const offset = Math.max(Number.parseInt(req.query.offset) || 0, 0);
        try {
            const data = await provider.listTreasureRobRecords(id, { limit, offset });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 清空抢夺记录
    app.delete('/api/treasure/records', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.clearTreasureRobRecords(id);
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 手动夺宝(用指定挑战书抢指定宝藏)
    app.post('/api/treasure/rob', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        const body = req.body || {};
        const gid = Number(body.gid) || 0;
        const treasureId = String(body.treasureId || '').trim();
        const bookItemId = Number(body.bookItemId) || 0;
        if (!gid || !treasureId || !bookItemId) {
            return res.status(400).json({ ok: false, error: '缺少 gid / treasureId / bookItemId' });
        }
        try {
            const data = await provider.robTreasure(id, {
                gid,
                treasureId,
                bookItemId,
                friendName: String(body.friendName || ''),
                source: 'manual',
                verify: body.verify !== false,
            });
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    // 立即执行一次自动夺宝
    app.post('/api/treasure/run-auto', async (req, res) => {
        const id = getAccId(req);
        if (!id) return res.status(400).json({ ok: false, error: '缺少账号 ID' });
        if (!checkAccountAccess(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
        try {
            const data = await provider.runTreasureRobNow(id, req.body || {});
            res.json({ ok: true, data });
        } catch (e) { res.json({ ok: false, error: e.message }); }
    });

    app.post('/api/activity/star/light-up', withAccount((accountId, req) => provider.lightUpStar(accountId, req.body || {}), { softErrors: false }));

    // ============ 协议观察 (自动发现游戏更新) ============
    // 机器人跑着就在采集: data/protocol/catalog-<账号>.json
    // 这里是"合并所有账号 + 对比基线"的只读视图, 以及把当前结果冻结成基线的操作。
    app.get('/api/protocol/overview', (req, res) => {
        try {
            const overview = protocolCatalog.getOverview();
            // 默认不回传样本 hex(体积大), 除非显式要
            if (req.query.samples !== '1') {
                overview.interfaces = overview.interfaces.map(({ samples, ...rest }) => rest);
            }
            res.json({ ok: true, data: overview });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 看某个接口的字段树/字符串(用采集到的样本现场解, 不依赖 .proto)
    app.get('/api/protocol/inspect', (req, res) => {
        try {
            const keyword = String(req.query.key || '').trim();
            if (!keyword) return res.json({ ok: false, error: '需要 key, 如 gamepb.activitypb.ActivityService.List' });
            const overview = protocolCatalog.getOverview();
            // 支持短名(ActivityService.List)与全名; 命中多个时全部返回
            const matched = overview.interfaces.filter(i => i.key.includes(keyword));
            if (!matched.length) return res.json({ ok: false, error: `还没采到该接口: ${keyword}` });

            // 样本被 overview 默认过滤掉了, 这里直接读原始文件拿样本
            const sources = protocolCatalog.listRawCatalogs();
            const mode = String(req.query.mode || 'tree');
            const depth = Number(req.query.depth) || 5;
            const decoded = [];
            for (const target of matched.slice(0, 3)) {
                const samples = [];
                for (const data of sources) {
                    for (const it of (data.interfaces || [])) {
                        if (it.key !== target.key) continue;
                        for (const s of (it.samples || [])) samples.push({ accountId: data.accountId, ...s });
                    }
                }
                // 响应/推送才带数据, 请求体通常只有几个参数 —— 先 S->C
                samples.sort((a, b) => (a.dir === b.dir ? 0 : (a.dir === 'S->C' ? -1 : 1)));
                decoded.push({
                    key: target.key,
                    count: target.count,
                    sampleCount: samples.length,
                    samples: samples.slice(0, 3).map((s) => {
                        const buf = Buffer.from(s.hex || '', 'hex');
                        return {
                            accountId: s.accountId || '',
                            dir: s.dir,
                            bytes: s.bytes,
                            truncated: !!s.truncated,
                            lines: mode === 'strings'
                                ? protocolCatalog.wire.collectStrings(buf)
                                : protocolCatalog.wire.describe(buf, { depth }),
                        };
                    }),
                });
            }
            res.json({ ok: true, data: { keyword, mode, decoded } });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // 把当前采集结果定成基线: 之后新出现的接口/字段都是"更新"
    app.post('/api/protocol/baseline', (req, res) => {
        try {
            const baseline = protocolCatalog.freezeBaseline();
            res.json({ ok: true, data: { frozenAt: baseline.frozenAt, interfaceCount: baseline.interfaces.length } });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.get('/api/solar-terms', withAccount(accountId => provider.getSolarTerms(accountId), { softErrors: false }));

    app.post('/api/solar-terms/claim', withAccount((accountId, req) => provider.claimSolarTerms(accountId, (req.body || {}).id), { softErrors: false }));


    app.get('*', (req, res) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/game-config')) {
             return res.status(404).json({ ok: false, error: 'Not Found' });
        }
        if (fs.existsSync(webDist)) {
            res.sendFile(path.join(webDist, 'index.html'));
        } else {
            res.status(404).send('web build not found. Please build the web project.');
        }
    });

    const applySocketSubscription = (socket, accountRef = '') => {
        const incoming = String(accountRef || '').trim();
        const resolved = incoming && incoming !== 'all' ? resolveAccId(incoming) : '';

        // 获取当前用户信息
        const token = socket.data.adminToken;
        const currentUser = token ? tokenUserMap.get(token) : null;

        // 检查权限：如果指定了账号ID，检查用户是否有权访问
        if (resolved && currentUser) {
            // 管理员可以访问所有账号
            if (currentUser.role !== 'admin') {
                const accounts = getAccountList();
                const account = accounts.find(a => a.id === resolved);
                if (!account || account.username !== currentUser.username) {
                    // 无权访问，拒绝订阅
                    socket.emit('subscribed', { accountId: 'all', error: '无权访问此账号' });
                    // 只订阅all频道（空数据）
                    for (const room of socket.rooms) {
                        if (room.startsWith('account:')) socket.leave(room);
                    }
                    socket.join('account:all');
                    socket.data.accountId = '';
                    return;
                }
            }
        }

        for (const room of socket.rooms) {
            if (room.startsWith('account:')) socket.leave(room);
        }
        if (resolved) {
            socket.join(`account:${resolved}`);
            socket.data.accountId = resolved;
        } else {
            socket.join('account:all');
            socket.data.accountId = '';
        }
        socket.emit('subscribed', { accountId: socket.data.accountId || 'all' });

        try {
            const targetId = socket.data.accountId || '';
            const user = socket.data.user;

            if (targetId && provider && typeof provider.getStatus === 'function') {
                const currentStatus = provider.getStatus(targetId);
                socket.emit('status:update', { accountId: targetId, status: currentStatus });
            }
            if (provider && typeof provider.getLogs === 'function') {
                let currentLogs = provider.getLogs(targetId, { limit: 100 });
                if (!Array.isArray(currentLogs)) currentLogs = [];

                // 过滤日志：只返回用户有权限访问的账号的日志
                if (user) {
                    const accessibleIds = getAccessibleAccountIdsForUser(user);
                    currentLogs = currentLogs.filter(log => {
                        const logAccountId = log.accountId || log.id;
                        // 如果没有账号ID，只返回给用户自己的日志（系统日志）
                        if (!logAccountId) return true;
                        return accessibleIds.includes(logAccountId);
                    });
                }

                socket.emit('logs:snapshot', {
                    accountId: targetId || 'all',
                    logs: currentLogs,
                });
            }
            if (provider && typeof provider.getAccountLogs === 'function') {
                let currentAccountLogs = provider.getAccountLogs(100);
                if (!Array.isArray(currentAccountLogs)) currentAccountLogs = [];

                // 过滤账号操作日志：只返回用户有权限访问的账号的日志
                if (user) {
                    const accessibleIds = getAccessibleAccountIdsForUser(user);
                    currentAccountLogs = currentAccountLogs.filter(log => {
                        const logAccountId = log.accountId || log.id;
                        return accessibleIds.includes(logAccountId);
                    });
                }

                socket.emit('account-logs:snapshot', {
                    accountId: targetId || 'all',
                    logs: currentAccountLogs,
                });
            }
        } catch {
            // ignore snapshot push errors
        }
    };

    const port = CONFIG.adminPort || 3007;
    server = app.listen(port, '0.0.0.0', () => {
        adminLogger.info('admin panel started', { url: `http://localhost:${port}`, port });
    });

    io = new SocketIOServer(server, {
        path: '/socket.io',
        cors: {
            origin: '*',
            methods: ['GET', 'POST'],
            allowedHeaders: ['x-admin-token', 'x-account-id'],
        },
    });

    io.use((socket, next) => {
        const authToken = socket.handshake.auth && socket.handshake.auth.token
            ? String(socket.handshake.auth.token)
            : '';
        const headerToken = socket.handshake.headers && socket.handshake.headers['x-admin-token']
            ? String(socket.handshake.headers['x-admin-token'])
            : '';
        const token = authToken || headerToken;
        if (!token || !tokens.has(token)) {
            return next(new Error('Unauthorized'));
        }
        socket.data.adminToken = token;
        // 存储用户信息到socket
        socket.data.user = tokenUserMap.get(token);
        return next();
    });

    io.on('connection', (socket) => {
        const initialAccountRef = (socket.handshake.auth && socket.handshake.auth.accountId)
            || (socket.handshake.query && socket.handshake.query.accountId)
            || '';
        applySocketSubscription(socket, initialAccountRef);
        socket.emit('ready', { ok: true, ts: Date.now() });

        socket.on('subscribe', (payload) => {
            const body = (payload && typeof payload === 'object') ? payload : {};
            applySocketSubscription(socket, body.accountId || '');
        });
    });
}

module.exports = {
    startAdminServer,
    emitRealtimeStatus,
    emitRealtimeLog,
    emitRealtimeAccountLog,
};
