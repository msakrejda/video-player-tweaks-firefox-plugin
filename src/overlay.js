// The on-screen layer: subtitles and short status messages.
const overlay = (() => {
  let layer, subtitles, toast, toastTimer;

  function ensure() {
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'vpt-layer';
      layer.setAttribute('popover', 'manual');
      subtitles = document.createElement('div');
      subtitles.className = 'vpt-subtitles';
      toast = document.createElement('div');
      toast.className = 'vpt-toast';
      layer.append(subtitles, toast);
    }
    if (!layer.isConnected) document.documentElement.append(layer);
    // A popover sits in the browser's top layer, so it shows above any fullscreen element.
    if (!layer.matches(':popover-open')) layer.showPopover();
  }

  // Whatever entered the top layer last is on top, so re-enter after going fullscreen.
  document.addEventListener('fullscreenchange', () => {
    if (!layer?.isConnected) return;
    if (layer.matches(':popover-open')) layer.hidePopover();
    layer.showPopover();
  });

  return {
    setSubtitle(text) {
      if (!text && !layer) return;
      ensure();
      if (subtitles.textContent !== text) subtitles.textContent = text;
    },
    setActive(active) {
      document.documentElement.classList.toggle('vpt-active', active);
      if (!active) this.setSubtitle('');
    },
    toast(message, ms = 1200) {
      ensure();
      toast.textContent = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toast.textContent = ''), ms);
    },
  };
})();
