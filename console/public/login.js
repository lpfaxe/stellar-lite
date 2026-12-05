const form = document.getElementById('loginForm');
const input = document.getElementById('code');
const toggleBtn = document.getElementById('toggleCode');
const msg = document.getElementById('loginMsg');
const submitBtn = document.getElementById('submitBtn');

let revealed = false;
function setRevealed(next) {
  revealed = Boolean(next);
  input.type = revealed ? 'text' : 'password';
  toggleBtn.textContent = revealed ? '隐藏' : '显示';
  toggleBtn.setAttribute('aria-label', revealed ? '隐藏口令' : '显示口令');
  toggleBtn.setAttribute('aria-pressed', revealed ? 'true' : 'false');
}

toggleBtn.addEventListener('click', () => {
  setRevealed(!revealed);
  input.focus();
  try {
    const len = input.value.length;
    input.setSelectionRange(len, len);
  } catch {}
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && revealed) {
    setRevealed(false);
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  msg.textContent = '验证中…';
  submitBtn.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: input.value.trim() }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      msg.textContent = data.message || '口令验证失败';
      return;
    }
    window.location.href = '/';
  } catch (err) {
    msg.textContent = err?.message || '网络请求失败';
  } finally {
    submitBtn.disabled = false;
  }
});
