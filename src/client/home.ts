import { ui } from '../viewer/site-language.ts';
import { $, $$, toast } from './api.ts';

const rolloutKey = 'tf3.home.rollout-v1';
const preferenceKey = 'tf3.home.version';
const sceneKey = 'tf3.home.scene';
const version = $('#home-version');
const theme = $('#home-theme');
const options = $$<HTMLButtonElement>('#home-themes button');
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const scenes = {
  day: new URL('./bay/day.webp', import.meta.url).href,
  night: new URL('./bay/night.webp', import.meta.url).href,
};
let sceneRequest = 0;

// An explicit choice still works within this tab when persistent storage is blocked.
const memory = new Map<string, string>();
function read(key: string): string | null {
  if (memory.has(key)) return memory.get(key)!;
  try {
    const temporary = sessionStorage.getItem(key);
    if (temporary !== null) return temporary;
  } catch { /* Session storage unavailable */ }
  try { return localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string): void {
  memory.delete(key);
  try {
    localStorage.setItem(key, value);
  } catch {
    try { sessionStorage.setItem(key, value); } catch { memory.set(key, value); }
    return;
  }
  try { sessionStorage.removeItem(key); } catch { /* No temporary preference */ }
}

function homeVersion(): 'classic' | 'bay' {
  const choice = read(preferenceKey);
  if (choice === 'classic' || choice === 'bay') return choice;
  try {
    const group = localStorage.getItem(rolloutKey);
    if (group === 'classic' || group === 'bay') return group;
    // Half the possible byte values. Persist only a group, independent of daily traffic IDs.
    const assigned = crypto.getRandomValues(new Uint8Array(1))[0] < 128 ? 'bay' : 'classic';
    localStorage.setItem(rolloutKey, assigned);
    return assigned;
  } catch {
    // Avoid re-randomizing on every navigation when assignment cannot be persisted.
    return 'classic';
  }
}

function preference(): 'day' | 'night' | 'system' {
  const value = read(sceneKey);
  if (value === 'steam') return 'day';
  return value === 'day' || value === 'night' ? value : 'system';
}

async function showScene(): Promise<void> {
  const request = ++sceneRequest;
  const mode = preference();
  const scene = mode === 'system' ? (systemDark.matches ? 'night' : 'day') : mode;
  for (const option of options) {
    const selected = option.dataset.theme === mode;
    option.setAttribute('aria-pressed', String(selected));
    if (selected) theme.title = option.textContent.trim();
  }
  $('#home-theme use').setAttribute('href', '#theme-' + mode);

  // Set the initial palette immediately, but only fade to a replacement after decoding.
  const body = document.body;
  body.dataset.scene ??= scene;
  const image = $<HTMLImageElement>('#bay-' + scene);
  if (!image.src || (image.complete && !image.naturalWidth)) image.src = scenes[scene];
  try {
    await image.decode();
  } catch {
    if (request !== sceneRequest) return;
    image.removeAttribute('src');
    toast(ui('背景加载失败，请重新选择外观。', 'Background failed to load. Select an appearance to retry.'));
    return;
  }
  if (request !== sceneRequest || body.dataset.scene === scene) return;
  body.classList.add('bay-transition');
  body.dataset.scene = scene;
}

export function setHomeActive(active: boolean): void {
  sceneRequest++;
  document.body.classList.remove('bay-transition');
  theme.setAttribute('aria-expanded', 'false');
  version.hidden = !active;
  if (!active) {
    delete document.body.dataset.home;
    delete document.body.dataset.scene;
    return;
  }
  const layout = homeVersion();
  document.body.dataset.home = layout;
  version.textContent = layout === 'bay' ? ui('返回旧版', 'Classic home') : ui('体验新版', 'Try new home');
  if (layout === 'bay') void showScene();
  else delete document.body.dataset.scene;
}

version.onclick = () => {
  write(preferenceKey, document.body.dataset.home === 'bay' ? 'classic' : 'bay');
  setHomeActive(true);
  $('#home').scrollTop = 0;
};

for (const option of options) {
  option.onclick = () => {
    write(sceneKey, option.dataset.theme!);
    theme.setAttribute('aria-expanded', 'false');
    theme.focus();
    void showScene();
  };
}
$('.home-appearance').addEventListener('focusout', event => {
  if (event.relatedTarget instanceof Node && !$('.home-appearance').contains(event.relatedTarget)) {
    theme.setAttribute('aria-expanded', 'false');
  }
});
systemDark.addEventListener('change', () => {
  if (document.body.dataset.home === 'bay' && preference() === 'system') void showScene();
});

window.addEventListener('storage', event => {
  if (document.body.dataset.home && (event.key === null || [rolloutKey, preferenceKey, sceneKey].includes(event.key))) {
    setHomeActive(true);
  }
});
