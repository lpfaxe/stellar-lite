export function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/**
 * 根据当前浏览器的访问入口（本机隧道 127.0.0.1 vs Tailscale 节点/IP）解析目标实例跳转地址，
 * 避免手机或异地设备在 Tailscale 访问时跳回 127.0.0.1。
 */
export function resolveInstanceHref(inst, { locationHref = '', currentInstance = null } = {}) {
  if (!inst || !inst.consoleUrl) return '';
  const locHref = locationHref || (typeof window !== 'undefined' && window.location ? window.location.href : '');
  let loc;
  try {
    loc = new URL(locHref);
  } catch {
    return inst.consoleUrl;
  }
  if (isLoopbackHost(loc.hostname)) {
    return inst.consoleUrl;
  }

  if (inst.remoteUrl) {
    try {
      const remote = new URL(inst.remoteUrl);
      if (currentInstance?.remoteUrl) {
        try {
          const curRemote = new URL(currentInstance.remoteUrl);
          if (curRemote.hostname.toLowerCase() === remote.hostname.toLowerCase()) {
            const pathPart = remote.pathname === '/' ? '' : remote.pathname.replace(/\/+$/, '');
            return `${loc.protocol}//${loc.hostname}${remote.port ? `:${remote.port}` : ''}${pathPart}`;
          }
        } catch {}
      }
      return inst.remoteUrl;
    } catch {
      return inst.remoteUrl;
    }
  }

  try {
    const consoleU = new URL(inst.consoleUrl);
    if (isLoopbackHost(consoleU.hostname)) {
      let port = consoleU.port;
      if (inst.probeUrl) {
        try {
          const probeU = new URL(inst.probeUrl);
          if (probeU.port) port = probeU.port;
        } catch {}
      }
      return `${loc.protocol}//${loc.hostname}${port ? `:${port}` : ''}`;
    }
    return inst.consoleUrl;
  } catch {
    return inst.consoleUrl;
  }
}
