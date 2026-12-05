const STORAGE_KEY = 'stellar_lite_theme';

export function initTheme(btn) {
  const saved = localStorage.getItem(STORAGE_KEY) || 'dark';
  apply(saved);
  btn?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    apply(next);
    localStorage.setItem(STORAGE_KEY, next);
  });

  function apply(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    if (btn) btn.textContent = t === 'dark' ? '切换浅色' : '切换深色';
  }
}
