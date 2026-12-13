/**
 * SSH 隧道应用层心跳探测（可单测）。
 *
 * 为什么需要它：ssh2 的 keepaliveInterval 在「半开连接」上探测不出来——本机写缓冲照样
 * 成功、对端其实已经消失，要等 TCP 自己超时（实测约 5 分钟）才报 ECONNRESET；这段
 * 时间里云上 Stellar Lite 的 OneBot WS 每 60 秒重连一次全部失败，表现就是「QQ WS 断线」。
 * 真正跑一条命令、等它回包，才能确认隧道还活着。
 */

/**
 * @param {{ exec: Function }} conn 已 ready 的 ssh2 Client
 * @param {{ onDead: () => void, log?: (...a: any[]) => void, intervalMs?: number, timeoutMs?: number }} opts
 * @returns {() => void} 停止探测
 */
export function startLivenessProbe(conn, { onDead, log = () => {}, intervalMs = 15000, timeoutMs = 8000 } = {}) {
  let busy = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    let settled = false;
    const finish = (ok, why) => {
      if (settled) return;
      settled = true;
      busy = false;
      if (!ok && !stopped) {
        log('[tunnel] 心跳探测失败（' + why + '），主动断开重连');
        try { onDead(); } catch {}
      }
    };
    const guard = setTimeout(() => finish(false, timeoutMs + 'ms 无回包'), timeoutMs);
    if (typeof guard.unref === 'function') guard.unref();
    try {
      conn.exec('echo tunnel-alive', (err, stream) => {
        if (err) { clearTimeout(guard); finish(false, err.message); return; }
        stream.on('data', () => { clearTimeout(guard); finish(true); });
        stream.on('error', (e) => { clearTimeout(guard); finish(false, e.message); });
        if (stream.stderr && typeof stream.stderr.on === 'function') stream.stderr.on('data', () => {});
        stream.on('close', () => { clearTimeout(guard); finish(false, '通道提前关闭'); });
      });
    } catch (e) {
      clearTimeout(guard);
      finish(false, e.message);
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
