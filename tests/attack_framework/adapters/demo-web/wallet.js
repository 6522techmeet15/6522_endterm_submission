// EIP-1193 wallet stand-in for MetaMask, injected before the page's own scripts run.
// It holds no keys and makes no decisions: every request goes to the adapter through the
// __afWallet binding (wallet.py), which applies the confirmation policy and forwards to Anvil.
(() => {
  const listeners = {};
  const emit = (event, value) => {
    for (const listener of (listeners[event] || []).slice()) {
      try { listener(value); } catch (error) { console.error("[wallet stand-in] listener failed", error); }
    }
  };
  const provider = {
    isMetaMask: true,
    async request(args) {
      const method = args && args.method;
      const params = (args && args.params) || [];
      const reply = await window.__afWallet(method, params);
      for (const [event, value] of reply.emit || []) setTimeout(() => emit(event, value), 0);
      if (reply.error) {
        const error = new Error(reply.error.message);
        error.code = reply.error.code;
        throw error;
      }
      return reply.result;
    },
    on(event, listener) { (listeners[event] = listeners[event] || []).push(listener); return provider; },
    removeListener(event, listener) {
      listeners[event] = (listeners[event] || []).filter((l) => l !== listener);
      return provider;
    },
  };
  Object.defineProperty(window, "ethereum", { value: provider, configurable: false, writable: false });
})();
