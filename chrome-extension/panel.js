const TARGET_URL = 'http://127.0.0.1:8788/ui';
const HEALTH_URL = 'http://127.0.0.1:8788/health';
const frame = document.getElementById('frame');
const offline = document.getElementById('offline');
const retryBtn = document.getElementById('retryBtn');

async function connect() {
  try {
    const res = await fetch(HEALTH_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error('bad status');
    offline.classList.remove('show');
    frame.style.display = 'block';
    if (frame.src !== TARGET_URL) frame.src = TARGET_URL;
  } catch {
    frame.style.display = 'none';
    offline.classList.add('show');
  }
}

retryBtn.addEventListener('click', connect);
connect();
