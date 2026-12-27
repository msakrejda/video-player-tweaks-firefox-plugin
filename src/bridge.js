// Content-script side of the channel to page.js.
const bridge = (() => {
  let nextId = 1;
  const pending = new Map();

  document.addEventListener('vpt:response', (event) => {
    const { id, value, error } = JSON.parse(event.detail);
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(new Error(error));
    else request.resolve(value);
  });

  return {
    call(op, arg) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${op} timed out`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        document.dispatchEvent(
          new CustomEvent('vpt:request', { detail: JSON.stringify({ id, op, arg }) })
        );
      });
    },
    onManifest(callback) {
      document.addEventListener('vpt:manifest', (event) => callback(JSON.parse(event.detail)));
    },
  };
})();
