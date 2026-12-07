// 登录失败限速：内存滑动窗口，按 IP 与账号双维度计数
// 目的：挡住在线撞库/爆破，同时不误伤正常用户（成功后立即清零）

const DEFAULTS = {
  maxFailures: 5,        // 窗口内允许的失败次数
  windowMs: 15 * 60_000, // 统计窗口
  lockMs: 15 * 60_000,   // 锁定时长
};

export class LoginGuard {
  constructor(opts = {}) {
    this.opt = { ...DEFAULTS, ...opts };
    this.buckets = new Map(); // key -> { count, first, until }
    this.timer = setInterval(() => this.sweep(), 5 * 60_000);
    if (this.timer.unref) this.timer.unref();
  }

  sweep() {
    const now = Date.now();
    for (const [k, b] of this.buckets) {
      const expired = b.until ? b.until <= now : now - b.first > this.opt.windowMs;
      if (expired) this.buckets.delete(k);
    }
  }

  // 返回剩余锁定毫秒数；0 表示未锁定
  lockedFor(keys) {
    const now = Date.now();
    let worst = 0;
    for (const k of keys) {
      const b = this.buckets.get(k);
      if (b && b.until && b.until > now) worst = Math.max(worst, b.until - now);
    }
    return worst;
  }

  fail(keys) {
    const now = Date.now();
    for (const k of keys) {
      let b = this.buckets.get(k);
      if (!b || (b.until ? b.until <= now : now - b.first > this.opt.windowMs)) {
        b = { count: 0, first: now, until: 0 };
        this.buckets.set(k, b);
      }
      b.count += 1;
      if (b.count >= this.opt.maxFailures) b.until = now + this.opt.lockMs;
    }
  }

  succeed(keys) {
    for (const k of keys) this.buckets.delete(k);
  }

  // 管理员手动解锁
  clear(keys) {
    for (const k of keys) this.buckets.delete(k);
  }
}
