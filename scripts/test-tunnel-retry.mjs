import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, timeoutMs = 1200) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

export async function runTunnelRetryTests({ testCase }) {
  const { startReverseForwards } = await import('../scripts/tunnel.mjs');

  await testCase('TestTunnelRetry1: 反向隧道 forwardIn 绑定失败自动退避重试，成功后不再重复', async () => {
    const calls = [];
    const logs = [];
    const conn = {
      forwardIn(host, port, cb) {
        calls.push({ host, port });
        if (port === 3002) { setImmediate(() => cb(null)); return; }
        const n = calls.filter((c) => c.port === 3003).length;
        if (n === 1) setImmediate(() => cb(new Error('Unable to bind to 127.0.0.1:3003')));
        else setImmediate(() => cb(null));
      },
    };
    const stop = startReverseForwards(conn, [3002, 3003], { log: (...a) => logs.push(a.join(' ')), retryDelaysMs: [15, 20] });
    assert.equal(calls.filter((c) => c.port === 3002).length, 1, '3002 第一次就成功，只应调用一次');
    assert.equal(calls.filter((c) => c.port === 3003).length, 1, '3003 第一次失败，等待重试');
    await waitFor(() => logs.join('\n').includes('远程 127.0.0.1:3002 已指向本机 3002'));
    await waitFor(() => logs.join('\n').includes('远程 127.0.0.1:3003 已指向本机 3003'));
    const text = logs.join('\n');
    assert.ok(text.includes('远程端口 3003 绑定失败：Unable to bind to 127.0.0.1:3003'), '失败要打日志，实际：' + text);
    assert.equal(calls.filter((c) => c.port === 3003).length, 2, '3003 应在退避后重试成功');
    assert.ok(calls.every((c) => c.host === '127.0.0.1'), '应绑定到服务器回环地址');
    const before = calls.length;
    await sleep(40);
    assert.equal(calls.length, before, '成功后不得再重复绑定');
    stop();
  });

  await testCase('TestTunnelRetry2: 绑定持续失败会继续重试；stop 清掉定时器；同步抛错按失败处理', async () => {
    const calls = [];
    const conn = { forwardIn(host, port) { calls.push(port); throw new Error('boom'); } };
    const stop = startReverseForwards(conn, [3002], { log: () => {}, retryDelaysMs: [12, 18] });
    await sleep(8);
    assert.equal(calls.length, 1, '同步 throw 应被当作一次失败');
    await waitFor(() => calls.length >= 2);
    await waitFor(() => calls.length >= 3);
    stop();
    const atStop = calls.length;
    await sleep(60);
    assert.equal(calls.length, atStop, 'stop() 之后不得再重试');
  });
}
