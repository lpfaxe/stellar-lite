const STORAGE_KEY = 'stellar_lite_theme';

export function initTheme(btn) {
  const buttons = new Set(Array.from(document.querySelectorAll('.js-theme-toggle')));
  if (btn) buttons.add(btn);

  const saved = localStorage.getItem(STORAGE_KEY) || 'dark';
  apply(saved);

  buttons.forEach((el) => {
    el.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      apply(next);
      localStorage.setItem(STORAGE_KEY, next);
    });
  });

  function apply(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    buttons.forEach((el) => {
      el.textContent = t === 'dark' ? '切换浅色' : '切换深色';
    });
    const metaTheme = document.getElementById('metaThemeColor');
    if (metaTheme) {
      metaTheme.setAttribute('content', t === 'dark' ? '#0e1013' : '#f5f5f4');
    }
  }
}
