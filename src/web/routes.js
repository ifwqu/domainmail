// 路由定义：认证、邮件、设置、管理后台
import fs from 'node:fs';
import { DomainError, isValidEmail, normalizeEmail } from '../account.js';
import { HttpError, rawResponse } from './server.js';
import { buildMime } from '../mime.js';
import { SYSTEM_FOLDERS } from '../store.js';
import { LoginGuard } from './ratelimit.js';

export function registerRoutes(web, { cfg, db, store, dkim, account, outbox, tlsProvider, telegram }) {
  const adminPath = cfg.http.adminPath || '/admin';

  const wrap = (fn) => async (ctx) => {
    try {
      return await fn(ctx);
    } catch (e) {
      if (e instanceof DomainError) throw new HttpError(400, e.message);
      throw e;
    }
  };

  // ============ 认证 ============
  // 登录失败限速：IP + 账号 双维度，5 次/15 分钟锁 15 分钟
  const guard = new LoginGuard({
    maxFailures: cfg.http.loginMaxFailures ?? 5,
    windowMs: (cfg.http.loginWindowSeconds ?? 900) * 1000,
    lockMs: (cfg.http.loginLockSeconds ?? 900) * 1000,
  });
  web.loginGuard = guard;

  web.post('/api/auth/login', wrap(async (ctx) => {
    const { email, password } = ctx.body || {};
    if (!email || !password) throw new HttpError(400, '请输入邮箱和密码');
    const keys = [`ip:${ctx.ip}`, `acct:${String(email).toLowerCase().trim()}`];
    const locked = guard.lockedFor(keys);
    if (locked > 0) {
      const mins = Math.ceil(locked / 60000);
      throw new HttpError(429, `失败次数过多，请 ${mins} 分钟后再试`);
    }
    let u;
    try {
      u = account.login(email, password, ctx.ip);
    } catch (e) {
      guard.fail(keys);
      throw e;
    }
    guard.succeed(keys);
    web.setSession(ctx, { uid: u.id, tv: Number(u.token_version || 0) });
    return { ok: true, user: publicUser(u) };
  }));

  web.post('/api/auth/logout', async (ctx) => {
    web.clearSession(ctx);
    return { ok: true };
  });

  web.get('/api/auth/me', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    return { user: publicUser(u) };
  }));

  web.post('/api/auth/register', wrap(async (ctx) => {
    const { email, password, displayName } = ctx.body || {};
    const u = account.register(email, password, displayName);
    web.setSession(ctx, { uid: u.id, tv: Number(u.token_version || 0) });
    return { ok: true, user: publicUser(u) };
  }));

  web.get('/api/auth/register-config', async () => ({
    allowSelfRegister: !!cfg.http.allowSelfRegister,
    registerDomains: cfg.http.registerDomains || [],
    brand: cfg.brand,
  }));

  web.post('/api/auth/password', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { oldPassword, newPassword } = ctx.body || {};
    account.changePassword(u.id, oldPassword, newPassword);
    // 改密后旧令牌全部失效，给当前这台设备重新签发一份
    const fresh = account.getUser(u.id);
    web.setSession(ctx, { uid: fresh.id, tv: Number(fresh.token_version || 0) });
    return { ok: true };
  }));

  // 管理员手动解除登录锁定（服务重启也会清空内存计数）
  web.post('/api/admin/login-unlock', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const { email, ip } = ctx.body || {};
    const keys = [];
    if (email) keys.push(`acct:${String(email).toLowerCase().trim()}`);
    if (ip) keys.push(`ip:${String(ip).trim()}`);
    if (keys.length) guard.clear(keys);
    else guard.buckets.clear();
    return { ok: true, cleared: keys.length || 'all' };
  }));

  // ============ 文件夹与邮件 ============
  web.get('/api/folders', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const mailbox = ctx.query.get('mailbox') || null;
    // 校验 mailbox 属于当前用户（主邮箱或别名）
    const mb = mailbox ? await resolveMailbox(db, account, u, mailbox) : null;
    const counts = mailbox
      ? countByMailbox(store, db, u.id, mailbox)
      : store.folderCounts(u.id);
    return {
      folders: SYSTEM_FOLDERS.map((f) => ({ name: f, ...counts[f] })),
      total: Object.values(counts).reduce((a, b) => a + b.total, 0),
      mailbox: mb,
    };
  }));

  web.get('/api/messages', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const folder = ctx.query.get('folder') || 'INBOX';
    const limit = Math.min(Number(ctx.query.get('limit')) || 30, 200);
    const offset = Number(ctx.query.get('offset')) || 0;
    const search = ctx.query.get('q') || '';
    const unreadOnly = ctx.query.get('unread') === '1';
    const mailbox = ctx.query.get('mailbox') || null;
    if (mailbox) await resolveMailbox(db, account, u, mailbox);
    const rows = store.listMessages(u.id, folder, { limit, offset, search, unreadOnly, mailbox });
    return {
      messages: rows.map((r) => ({
        id: r.id,
        uid: r.uid,
        folder: r.folder,
        mailbox: r.mailbox,
        subject: r.subject || '(无主题)',
        from: r.from_addr,
        fromName: r.from_name,
        to: r.to_addrs,
        date: r.date,
        size: r.size,
        snippet: r.snippet,
        hasAttachment: !!r.has_attachment,
        seen: r.flags.includes('\\Seen'),
        flagged: r.flags.includes('\\Flagged'),
        spamScore: r.spam_score,
      })),
      total: mailbox ? store.countFolder(u.id, folder, mailbox).total : store.countFolder(u.id, folder).total,
    };
  }));

  web.get('/api/messages/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const msg = store.getMessage(u.id, Number(ctx.params.id));
    if (!msg) throw new HttpError(404, '邮件不存在');
    store.addFlags(u.id, msg.id, ['\\Seen']);
    const atts = store.attachmentsOf(msg.id).map((a) => ({
      id: a.id, filename: a.filename, mime: a.mime, size: a.size,
      inline: !!a.is_inline, contentId: a.content_id || '',
    }));
    return {
      id: msg.id,
      subject: msg.subject,
      from: msg.from_addr,
      fromName: msg.from_name,
      to: msg.to_addrs,
      cc: msg.cc_addrs,
      date: msg.date,
      size: msg.size,
      text: msg.body_text,
      html: msg.body_html,
      messageId: msg.message_id,
      folder: msg.folder,
      mailbox: msg.mailbox,
      flags: msg.flags.split(' ').filter(Boolean),
      spamScore: msg.spam_score,
      spamReason: msg.spam_reason,
      attachments: atts,
    };
  }));

  web.get('/api/messages/:id/raw', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const msg = store.getMessage(u.id, Number(ctx.params.id));
    if (!msg) throw new HttpError(404, '邮件不存在');
    const raw = store.readRaw(msg);
    return rawResponse(raw, 200, {
      'Content-Type': 'message/rfc822',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(msg.subject || 'message')}.eml"`,
    });
  }));

  web.get('/api/attachments/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const att = db.get('SELECT * FROM attachments WHERE id = ?', Number(ctx.params.id));
    if (!att) throw new HttpError(404, '附件不存在');
    const msg = store.getMessage(u.id, att.message_id);
    if (!msg) throw new HttpError(403, '无权访问');
    const full = store.rawFullPath(att.path);
    if (!fs.existsSync(full)) throw new HttpError(404, '文件已丢失');
    const body = fs.readFileSync(full);
    return rawResponse(body, 200, {
      'Content-Type': att.mime || 'application/octet-stream',
      'Content-Disposition': `${att.is_inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
      'Content-Length': body.length,
    });
  }));

  // 一键全部标为已读：指定文件夹（可选按 mailbox）
  web.post('/api/messages/mark-all-read', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const folder = (ctx.body && ctx.body.folder) || ctx.query.get('folder') || 'INBOX';
    const mailbox = (ctx.body && ctx.body.mailbox) || ctx.query.get('mailbox') || null;
    if (mailbox) await resolveMailbox(db, account, u, mailbox);
    const count = store.markAllRead(u.id, folder, mailbox);
    return { ok: true, marked: count };
  }));

  web.post('/api/messages/:id/flags', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { add = [], remove = [] } = ctx.body || {};
    if (add.length) store.addFlags(u.id, Number(ctx.params.id), add);
    if (remove.length) store.removeFlags(u.id, Number(ctx.params.id), remove);
    return { ok: true };
  }));

  web.post('/api/messages/:id/move', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { folder } = ctx.body || {};
    store.moveMessage(u.id, Number(ctx.params.id), folder);
    return { ok: true };
  }));

  web.delete('/api/messages/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const id = Number(ctx.params.id);
    const msg = store.getMessage(u.id, id);
    if (!msg) throw new HttpError(404, '邮件不存在');
    // 非回收站：软删进回收站；回收站内：彻底删除
    if (msg.folder !== 'Trash') {
      store.moveMessage(u.id, id, 'Trash');
      return { ok: true, trashed: true };
    }
    store.deleteMessage(u.id, id);
    return { ok: true, deleted: true };
  }));

  web.post('/api/messages/batch-delete', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids : [];
    const hard = !!ctx.body?.hard;
    let deleted = 0;
    let trashed = 0;
    const skipped = [];
    for (const raw of ids) {
      const id = Number(raw);
      const msg = id ? store.getMessage(u.id, id) : null;
      if (!msg) { skipped.push(raw); continue; }
      // 硬删：来自回收站或显式 hard；否则软删进回收站
      if (hard || msg.folder === 'Trash') {
        store.deleteMessage(u.id, id);
        deleted++;
      } else {
        store.moveMessage(u.id, id, 'Trash');
        trashed++;
      }
    }
    return { ok: true, deleted, trashed, skipped };
  }));

  web.post('/api/folders/:folder/empty', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const n = store.emptyFolder(u.id, ctx.params.folder);
    return { ok: true, deleted: n };
  }));

  // ============ 发信 ============
  web.post('/api/send', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { to = '', cc = '', bcc = '', subject = '', text = '', html = '', attachments = [], inReplyTo = '', references = '', from } = ctx.body || {};

    const parseList = (s) => String(s).split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
    const toList = parseList(to).map((a) => ({ name: '', address: normalizeEmail(a) }));
    const ccList = parseList(cc).map((a) => ({ name: '', address: normalizeEmail(a) }));
    const bccList = parseList(bcc).map((a) => ({ name: '', address: normalizeEmail(a) }));

    if (!toList.length && !ccList.length && !bccList.length) throw new HttpError(400, '至少需要一个收件人');
    for (const a of [...toList, ...ccList, ...bccList]) {
      if (!isValidEmail(a.address)) throw new HttpError(400, `收件人地址无效：${a.address}`);
    }

    const senderAddr = normalizeEmail(from || u.email);
    if (senderAddr !== u.email.toLowerCase()) {
      // 必须是自己拥有的别名
      const alias = db.get('SELECT * FROM aliases WHERE address = ? AND active = 1', senderAddr);
      if (!alias) throw new HttpError(403, '不能使用该发件人地址');
      const targets = safeJson(alias.targets).map((t) => String(t).toLowerCase());
      if (!targets.includes(u.email.toLowerCase())) throw new HttpError(403, '不能使用该发件人地址');
    }

    const atts = [];
    for (const a of attachments) {
      if (!a?.filename || !a?.content) continue;
      atts.push({
        filename: a.filename,
        mime: a.mime || 'application/octet-stream',
        content: Buffer.from(a.content, 'base64'),
        contentId: a.contentId || '',
        inline: !!a.inline,
      });
    }

    const { raw, messageId } = buildMime({
      from: { name: u.display_name || '', address: senderAddr },
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject,
      text,
      html,
      attachments: atts,
      inReplyTo,
      references,
    });

    // DKIM
    let outRaw = raw;
    const domain = senderAddr.split('@')[1];
    if (dkim.forDomain(domain)) {
      try { outRaw = dkim.sign(raw, domain); } catch (e) { /* 签名失败不阻断 */ }
    }

    // 已发送记录记在实际使用的发件地址下
    store.appendSent({ userId: u.id, mailbox: senderAddr, raw: outRaw });

    const allRcpt = [...toList, ...ccList, ...bccList].map((a) => a.address);
    let local = 0;
    let queued = 0;
    for (const r of allRcpt) {
      const dom = r.split('@')[1];
      if (store.isLocalDomain(dom) && store.expandRecipient(r)) {
        store.deliver({ raw: outRaw, to: [r], folder: 'INBOX' });
        local++;
      } else {
        outbox.add({ userId: u.id, mailFrom: senderAddr, rcptTo: r, raw: outRaw });
        queued++;
      }
    }

    db.run('INSERT INTO audit(at, actor, action, detail) VALUES(?,?,?,?)', Date.now(), u.email, 'send', `${subject} -> ${allRcpt.join(',')}`);
    return { ok: true, messageId, local, queued };
  }));

  // ============ 草稿 ============
  web.post('/api/drafts', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { to = '', cc = '', subject = '', text = '', html = '', from = '' } = ctx.body || {};
    const senderAddr = normalizeEmail(from || u.email);
    const { raw } = buildMime({
      from: { name: u.display_name || '', address: senderAddr },
      to: to ? String(to).split(/[,;\s]+/).filter(Boolean).map((a) => ({ name: '', address: normalizeEmail(a) })) : [],
      cc: cc ? String(cc).split(/[,;\s]+/).filter(Boolean).map((a) => ({ name: '', address: normalizeEmail(a) })) : [],
      subject, text, html,
      date: new Date(),
    });
    const saved = store.deliver({ raw, to: [], folder: 'Drafts', userId: u.id, mailboxEmail: senderAddr, flags: ['\Seen', '\Draft'] });
    return { ok: true, id: saved[0]?.messageId || null };
  }));

  // ============ 个人设置 ============
  web.get('/api/settings', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const fwd = account.listForwards(u.id)[0] || null;
    const ar = account.getAutoresponder(u.email);
    return {
      user: publicUser(u),
      forward: fwd,
      autoresponder: ar,
      quotaMb: u.quota_mb,
      usedMb: Math.round((db.get('SELECT SUM(size) AS s FROM messages WHERE user_id = ?', u.id)?.s || 0) / 1048576),
      imap: { host: cfg.hostname, port: cfg.imap.port },
      smtp: { host: cfg.hostname, port: cfg.submission.port },
      apiKeys: account.listApiKeys(u.id),
    };
  }));

  web.post('/api/settings/forward', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { target, keepCopy } = ctx.body || {};
    if (!target) {
      account.deleteForward(u.email);
      return { ok: true, forward: null };
    }
    return { ok: true, forward: account.setForward(u.email, target, keepCopy ? 1 : 0) };
  }));

  web.post('/api/settings/autoresponder', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { subject, body, active } = ctx.body || {};
    if (active === false || (!subject && !body)) {
      account.deleteAutoresponder(u.email);
      return { ok: true, autoresponder: null };
    }
    return { ok: true, autoresponder: account.setAutoresponder(u.email, { subject, body, active: 1 }) };
  }));

  web.post('/api/settings/profile', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { displayName } = ctx.body || {};
    account.updateUser(u.id, { display_name: displayName || '' });
    return { ok: true };
  }));

  web.post('/api/settings/apikeys', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const { name } = ctx.body || {};
    return account.createApiKey(u.id, name || '');
  }));

  web.delete('/api/settings/apikeys/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    account.deleteApiKey(u.id, Number(ctx.params.id));
    return { ok: true };
  }));

  // ============ 无限邮箱：用户自助管理别名 ============
  web.get('/api/aliases', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const list = account.listAliases(u.id).map((a) => ({
      id: a.id,
      address: a.address,
      targets: safeJson(a.targets),
      active: !!a.active,
      createdAt: a.created_at,
    }));
    const limit = Number(cfg.alias?.maxPerUser ?? 0);
    return {
      aliases: list,
      total: list.length,
      limit,
      unlimited: limit === 0,
      allowSelfCreate: !!cfg.alias?.allowSelfCreate,
      domains: account.listDomains().filter((d) => d.active).map((d) => d.name),
      maxBatch: Number(cfg.alias?.maxBatch ?? 500),
    };
  }));

  web.post('/api/aliases', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    if (!cfg.alias?.allowSelfCreate) throw new HttpError(403, '管理员已关闭自助创建别名');
    const { address, prefix, local, domain, targets } = ctx.body || {};
    const list = targets && String(targets).trim() ? targets : u.email;

    // 支持三种写法：
    //   1) address 完整地址：shop@example.com
    //   2) prefix + domain：shop + example.com
    //   3) 只给 prefix：自动用默认域名
    let full = '';
    if (address && String(address).includes('@')) {
      full = String(address).trim();
    } else {
      const name = String(prefix ?? local ?? address ?? '').trim().replace(/^@+/, '');
      if (!name) throw new HttpError(400, '请填写邮箱前缀');
      if (!/^[a-z0-9._+-]+$/i.test(name)) throw new HttpError(400, '前缀只能包含字母、数字、点、下划线、加号和减号');
      let dom = String(domain || '').trim().toLowerCase();
      if (!dom) {
        const first = account.listDomains().find((d) => d.active);
        if (!first) throw new HttpError(400, '还没有可用域名，请先在后台添加');
        dom = first.name;
      }
      full = `${name}@${dom}`;
    }

    const a = account.createAlias(full, list, { ownerId: u.id });
    return { ok: true, alias: { id: a.id, address: a.address, targets: safeJson(a.targets), active: true } };
  }));

  // 批量生成随机地址（无限邮箱核心功能）
  web.post('/api/aliases/batch', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    if (!cfg.alias?.allowSelfCreate) throw new HttpError(403, '管理员已关闭自助创建别名');
    const { count = 1, prefix = '', domain, targets } = ctx.body || {};
    const maxBatch = Number(cfg.alias?.maxBatch ?? 500);
    const n = Number(count) || 1;
    if (n < 1 || n > maxBatch) throw new HttpError(400, `单次创建数量需在 1-${maxBatch} 之间`);

    const dom = String(domain || '').toLowerCase();
    const d = db.get('SELECT * FROM domains WHERE name = ? AND active = 1', dom);
    if (!d) throw new HttpError(400, '请选择有效的域名');

    const limit = Number(cfg.alias?.maxPerUser ?? 0);
    if (limit > 0) {
      const owned = account.listAliases(u.id).length;
      if (owned + n > limit) throw new HttpError(400, `最多可创建 ${limit} 个别名，当前已有 ${owned} 个`);
    }

    const result = account.createAliasBatch({
      count: n,
      prefix: String(prefix || '').trim(),
      domain: dom,
      targets: targets && String(targets).trim() ? targets : u.email,
      ownerId: u.id,
    });
    return {
      ok: true,
      created: result.created.map((a) => a.address),
      errors: result.errors,
      count: result.created.length,
    };
  }));

  web.delete('/api/aliases/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const row = db.get('SELECT * FROM aliases WHERE id = ?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '别名不存在');
    // 只能删自己创建的（管理员不限）
    if (!u.is_admin && row.owner_id !== u.id) throw new HttpError(403, '无权删除该别名');
    account.deleteAlias(row.id);
    return { ok: true };
  }));

  // 批量删除别名（我的邮箱地址）：{ ids: [1,2,3] }
  web.post('/api/aliases/batch-delete', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    if (!ids.length) throw new HttpError(400, '请至少选择一个地址');
    let deleted = 0;
    const skipped = [];
    for (const id of ids) {
      const row = db.get('SELECT * FROM aliases WHERE id = ?', id);
      if (!row) { skipped.push({ id, reason: '别名不存在' }); continue; }
      if (!u.is_admin && row.owner_id !== u.id) { skipped.push({ id, reason: '无权删除' }); continue; }
      try { account.deleteAlias(row.id); deleted++; }
      catch (e) { skipped.push({ id, reason: e.message || '删除失败' }); }
    }
    return { ok: true, deleted, skipped };
  }));

  web.put('/api/aliases/:id', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const row = db.get('SELECT * FROM aliases WHERE id = ?', Number(ctx.params.id));
    if (!row) throw new HttpError(404, '别名不存在');
    if (!u.is_admin && row.owner_id !== u.id) throw new HttpError(403, '无权修改该别名');
    const { targets, active } = ctx.body || {};
    const a = account.updateAlias(row.id, { targets, active });
    return { ok: true, alias: { id: a.id, address: a.address, targets: safeJson(a.targets), active: !!a.active } };
  }));

  // 可用域名列表（建别名时选择）
  web.get('/api/domains/available', wrap(async (ctx) => {
    web.requireUser(ctx);
    return { domains: account.listDomains().filter((d) => d.active).map((d) => d.name) };
  }));

  // ============ 切换邮箱：可切换的身份列表 ============
  // 排序：主邮箱置顶 → 按域名（后缀）分组 → 组内按完整地址升序
  web.get('/api/mailboxes', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    const domainOf = (addr) => String(addr || '').split('@')[1] || '';
    const list = [{ address: u.email, type: 'primary', label: u.display_name || '主邮箱', domain: domainOf(u.email) }];

    for (const a of account.listAliases(u.id)) {
      if (!a.active) continue;
      list.push({ address: a.address, type: 'alias', label: a.address.split('@')[0], domain: domainOf(a.address) });
    }

    // 每个身份未读数
    for (const m of list) {
      m.unread = store.countFolder(u.id, 'INBOX', m.address).unread;
      m.total = store.countFolder(u.id, 'INBOX', m.address).total;
    }

    const primary = list.filter((m) => m.type === 'primary');
    const rest = list.filter((m) => m.type !== 'primary')
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.address.localeCompare(b.address));

    // 分组视图：domain -> 地址数组，域名按字母序；主邮箱并入自己的后缀组并排首位
    const groups = [];
    for (const m of [...primary, ...rest]) {
      let g = groups.find((x) => x.domain === m.domain);
      if (!g) { g = { domain: m.domain, items: [] }; groups.push(g); }
      g.items.push(m.address);
    }
    groups.sort((a, b) => a.domain.localeCompare(b.domain));

    return {
      mailboxes: [...primary, ...rest],
      groups,
      current: ctx.query.get('current') || u.email,
    };
  }));

  // ============ 管理后台 ============
  web.get('/api/admin/stats', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return account.stats();
  }));

  web.get('/api/admin/domains', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return { domains: account.listDomains() };
  }));

  web.post('/api/admin/domains', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const { name, catchAll } = ctx.body || {};
    const d = account.addDomain(name, { catchAll });
    return { ok: true, domain: d, dns: dnsGuide(d.name) };
  }));

  web.put('/api/admin/domains/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const d = account.updateDomain(Number(ctx.params.id), ctx.body || {});
    return { ok: true, domain: d };
  }));

  web.delete('/api/admin/domains/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    account.deleteDomain(Number(ctx.params.id));
    return { ok: true };
  }));

  web.get('/api/admin/domains/:id/dns', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const d = db.get('SELECT * FROM domains WHERE id = ?', Number(ctx.params.id));
    if (!d) throw new HttpError(404, '域名不存在');
    const rec = dkim.dnsRecordFor(d.name);
    return { domain: d.name, records: dnsGuide(d.name), dkim: rec };
  }));

  web.post('/api/admin/domains/:id/dkim/rotate', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const d = db.get('SELECT * FROM domains WHERE id = ?', Number(ctx.params.id));
    if (!d) throw new HttpError(404, '域名不存在');
    const k = dkim.rotate(d.name, { selector: d.dkim_selector });
    return { ok: true, dkim: dkim.dnsRecordFor(d.name) };
  }));

  web.get('/api/admin/users', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const list = account.listUsers({
      domain: ctx.query.get('domain') || null,
      q: ctx.query.get('q') || '',
    });
    return { users: list.map(publicUser) };
  }));

  web.post('/api/admin/users', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const { email, password, displayName, isAdmin, quotaMb } = ctx.body || {};
    const u = account.createUser({ email, password, displayName, isAdmin, quotaMb });
    return { ok: true, user: publicUser(u) };
  }));

  web.put('/api/admin/users/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const u = account.updateUser(Number(ctx.params.id), ctx.body || {});
    return { ok: true, user: publicUser(u) };
  }));

  web.post('/api/admin/users/:id/password', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    account.setPassword(Number(ctx.params.id), ctx.body?.password);
    return { ok: true };
  }));

  web.delete('/api/admin/users/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    account.deleteUser(Number(ctx.params.id));
    return { ok: true };
  }));

  // 批量删除账号：{ ids: [1,2,3] }
  web.post('/api/admin/users/batch-delete', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const me = web.requireUser(ctx);
    const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    if (!ids.length) throw new HttpError(400, '请至少选择一个账号');
    let deleted = 0;
    const skipped = [];
    for (const id of ids) {
      if (id === me.id) { skipped.push({ id, reason: '不能删除当前登录账号' }); continue; }
      const target = account.getUser(id);
      if (!target) { skipped.push({ id, reason: '账号不存在' }); continue; }
      try { account.deleteUser(id); deleted++; }
      catch (e) { skipped.push({ id, reason: e.message || '删除失败' }); }
    }
    return { ok: true, deleted, skipped };
  }));

  web.get('/api/admin/aliases', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return { aliases: account.listAliases() };
  }));

  web.post('/api/admin/aliases', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const { address, targets } = ctx.body || {};
    return { ok: true, alias: account.createAlias(address, targets) };
  }));

  web.delete('/api/admin/aliases/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    account.deleteAlias(Number(ctx.params.id));
    return { ok: true };
  }));

  web.get('/api/admin/forwards', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return { forwards: account.listForwards() };
  }));

  web.post('/api/admin/forwards', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const { address, target, keepCopy } = ctx.body || {};
    return { ok: true, forward: account.setForward(address, target, keepCopy ? 1 : 0) };
  }));

  web.delete('/api/admin/forwards/:address', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    account.deleteForward(ctx.params.address);
    return { ok: true };
  }));

  web.get('/api/admin/outbox', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const rows = db.all('SELECT * FROM outbox ORDER BY id DESC LIMIT 100');
    return { queue: rows, stats: outbox.stats() };
  }));

  web.post('/api/admin/outbox/:id/retry', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    db.run("UPDATE outbox SET status = 'queued', next_try_at = 0, attempts = 0 WHERE id = ?", Number(ctx.params.id));
    return { ok: true };
  }));

  web.delete('/api/admin/outbox/:id', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    const row = db.get('SELECT * FROM outbox WHERE id = ?', Number(ctx.params.id));
    if (row) {
      try { fs.unlinkSync(store.rawFullPath(row.raw_path)); } catch {}
      db.run('DELETE FROM outbox WHERE id = ?', row.id);
    }
    return { ok: true };
  }));

  web.get('/api/admin/telegram', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return { telegram: telegram ? telegram.status() : { enabled: false } };
  }));

  web.post('/api/admin/telegram/test', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    if (!telegram || !telegram.enabled) throw new HttpError(400, 'Telegram 推送未启用或未配置');
    const r = await telegram.sendTest(ctx.body?.text);
    return { ok: true, messageId: r?.message_id ?? null };
  }));

  web.get('/api/admin/audit', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return { audit: db.all('SELECT * FROM audit ORDER BY id DESC LIMIT 200') };
  }));

  web.get('/api/admin/config', wrap(async (ctx) => {
    web.requireAdmin(ctx);
    return {
      hostname: cfg.hostname,
      brand: cfg.brand,
      smtpPort: cfg.smtp.port,
      submissionPort: cfg.submission.port,
      imapPort: cfg.imap.port,
      httpPort: cfg.http.port,
      tls: {
        enabled: !!tlsProvider.get(),
        certFile: cfg.tls.certFile,
      },
      relay: {
        enabled: !!cfg.outbound.relay.enabled,
        type: cfg.outbound.relay.type,
        host: cfg.outbound.relay.host,
      },
      allowSelfRegister: !!cfg.http.allowSelfRegister,
      dkimSelector: cfg.dkim.selector,
    };
  }));

  // ============ 邮件客户端自动配置 ============
  web.get('/api/client-config', wrap(async (ctx) => {
    const u = web.requireUser(ctx);
    return {
      email: u.email,
      imap: { host: cfg.hostname, port: cfg.imap.port, security: 'STARTTLS' },
      smtp: { host: cfg.hostname, port: cfg.submission.port, security: 'STARTTLS', auth: true },
      webmail: `http://${cfg.hostname}:${cfg.http.port}/`,
    };
  }));
}

function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    isAdmin: !!u.is_admin,
    quotaMb: u.quota_mb,
    createdAt: u.created_at,
  };
}

function safeJson(s, fallback = []) {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

// 校验 mailbox 地址归属当前用户（主邮箱或其别名）
async function resolveMailbox(db, account, user, mailbox) {
  const addr = String(mailbox).toLowerCase().trim();
  if (addr === user.email.toLowerCase()) return addr;
  const alias = db.get('SELECT * FROM aliases WHERE address = ? AND active = 1', addr);
  if (alias) {
    const targets = safeJson(alias.targets).map((t) => String(t).toLowerCase());
    if (targets.includes(user.email.toLowerCase())) return addr;
  }
  throw new HttpError(403, '无权访问该邮箱');
}

// 按 mailbox 统计各文件夹数量
function countByMailbox(store, db, userId, mailbox) {
  const rows = db.all(
    `SELECT folder, COUNT(*) AS c,
            SUM(CASE WHEN instr(flags, '\\Seen') = 0 THEN 1 ELSE 0 END) AS u
     FROM messages WHERE user_id = ? AND mailbox = ? GROUP BY folder`,
    userId, mailbox
  );
  const out = {};
  for (const f of SYSTEM_FOLDERS) out[f] = { total: 0, unread: 0 };
  for (const r of rows) out[r.folder] = { total: Number(r.c), unread: Number(r.u || 0) };
  return out;
}

function dnsGuide(domain) {
  const host = _hostname;
  return [
    { type: 'MX', name: domain, value: `10 ${host}`, note: '收信指向本服务器' },
    { type: 'A', name: host, value: 'VPS_IP', note: '邮件服务器主机名解析' },
    { type: 'TXT', name: domain, value: 'v=spf1 mx ~all', note: 'SPF 发信授权' },
    { type: 'TXT', name: `_dmarc.${domain}`, value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}`, note: 'DMARC 策略' },
    { type: 'PTR', name: 'VPS_IP', value: host, note: '反向解析，需在 VPS 商家面板设置' },
  ];
}

let _hostname = 'mail.example.com';
export function setDnsHostname(h) { _hostname = h; }
