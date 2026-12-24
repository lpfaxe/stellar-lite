// Douyin link-source authorization seam. No browser data, cookie export or
// signature replay is implemented here. There is no verified official public
// source for arbitrary Douyin works at hand, so the production default stays
// disabled; a future officially authorized adapter can implement this contract.
export function createDouyinSourceProvider({ paths = null, getConfig = null, logger = null } = {}) {
  return {
    kind: 'official-disabled',
    async status() { return 'disabled'; },
    async resolve(_request = {}) { return { kind: 'unavailable', reason: 'official_authorization_not_configured', retryable: false }; },
    async revoke() { return { ok: true, revoked: 0 }; },
  };
}
