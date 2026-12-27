// 갤러리 배경 디렉터 (Character Gallery Background Director) v1.0.4
// Marinara Engine Personal Extension (client / full_page_access)

const M = typeof marinara !== 'undefined' ? marinara : null;
const rawFetch = window.fetch.bind(window);
const apiFetch = (url, init) => (M?.fetch ? M.fetch(url, init) : rawFetch(url, init));

const DEFAULTS = {
  enabled: true,
  activationMode: 'per-chat', // 'per-chat' (켠 채팅방만 작동) | 'all-except' (모든 방 기본 작동)
  autoPreserveUploadNames: true,
  primaryConnectionId: '',
  fallbackConnectionId: '',
  visionConnectionId: '',
  requestTimeoutSec: 32,
  onlyBackgroundTagged: false,
  eagerSwitch: false,
  persistToChatApi: true,
  fitMode: 'cover', // 'cover' | 'contain-blur'
  focalY: 22,       // 인물 상단 초점 기본값 (22%)
  dimOpacity: 24,   // 0..75 (%)
  blurPx: 0,        // 0..16 (px)
  imgOpacity: 100,  // 20..100 (%)
  fabPos: null,     // { right, bottom } 사용자 드래그 위치
  enabledChats: {}, // activationMode === 'per-chat' 일 때 켜 둔 채팅방
  disabledChats: {},// activationMode === 'all-except' 일 때 꺼 둔 채팅방
  chatConfigs: {},  // chatId -> { fitMode, focalY, dimOpacity, blurPx, imgOpacity, eagerSwitch }
  excludedImages: {},
  nameOverrides: {},
  tagOverrides: {},
  chatBgCache: {},
  messageBgMap: {}
};

const MAX_CANDIDATES = 450;
const NANOID_LIKE_RE = /^[A-Za-z0-9_-]{19,25}$/;

let state = { ...DEFAULTS };
let alive = true;
let saveTimer = null;

// 런타임 캐시
let connectionsCache = [];
let charactersCache = [];
let galleryCache = new Map(); // charId -> { at, items }
let activeChatId = null;
let activeChatData = null;
let lastHandledTurnKey = '';
let busyPicking = false;
let busyMatching = false;
let statusText = '대기 중';

// 비전 배치 태깅 상태
let batchJob = {
  running: false,
  abort: false,
  done: 0,
  total: 0,
  currentName: ''
};

// 모달 UI 상태
let modalEl = null;
let activeTab = 'settings'; // 'settings' | 'gallery'
let selectedCharId = '';
let gallerySearchQuery = '';
let galleryOnlyEmptyFilter = false;
let renderModalBody = null;

// 채팅 배경 스테이지 상태
let stageHost = null;
let stageEl = null;
let layerA = null;
let layerB = null;
let blurLayer = null;
let activeLayerIdx = 0;
let currentDisplayedUrl = '';

function logInfo(...args) {
  if (M?.log?.info) M.log.info('[갤러리 배경 디렉터]', ...args);
}

function logWarn(...args) {
  if (M?.log?.warn) M.log.warn('[갤러리 배경 디렉터]', ...args);
}

function isSafeSameOriginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl, location.origin);
    return u.origin === location.origin && (u.protocol === 'http:' || u.protocol === 'https:') && u.pathname.startsWith('/api/');
  } catch (_) {
    return false;
  }
}

function urlBelongsToChatCharacters(rawUrl, chatData) {
  if (!isSafeSameOriginUrl(rawUrl)) return false;
  const m = String(rawUrl).match(/\/api\/characters\/([^/]+)\/gallery\/file\//);
  if (!m) return true;
  const ownerCharId = decodeURIComponent(m[1]);
  const charIds = Array.isArray(chatData?.characterIds) ? chatData.characterIds : [];
  if (charIds.length === 0) return true;
  return charIds.includes(ownerCharId);
}

function setStatus(msg) {
  statusText = msg;
  updateLauncherIndicators();
  const el = modalEl?.querySelector('[data-cgbg-status]');
  if (el) el.textContent = msg;
}

async function loadState() {
  try {
    const localRaw = localStorage.getItem('cgbg-director-v1');
    const localObj = localRaw ? JSON.parse(localRaw) : null;
    const remoteObj = M?.storage ? await M.storage.get() : null;
    const loaded = (remoteObj && Object.keys(remoteObj).length > 0) ? remoteObj : localObj;

    if (loaded && typeof loaded === 'object') {
      const hadActivationMode = typeof loaded.activationMode === 'string';
      state = { ...DEFAULTS, ...loaded };
      if (!state.nameOverrides || typeof state.nameOverrides !== 'object') state.nameOverrides = {};
      if (!state.tagOverrides || typeof state.tagOverrides !== 'object') state.tagOverrides = {};
      if (!state.excludedImages || typeof state.excludedImages !== 'object') state.excludedImages = {};
      if (!state.enabledChats || typeof state.enabledChats !== 'object') state.enabledChats = {};
      if (!state.disabledChats || typeof state.disabledChats !== 'object') state.disabledChats = {};
      if (!state.chatConfigs || typeof state.chatConfigs !== 'object') state.chatConfigs = {};
      if (!state.chatBgCache || typeof state.chatBgCache !== 'object') state.chatBgCache = {};

      // 이전 버전에서 이미 배경이 적용되었던 채팅방은 per-chat 전환 시 자동으로 켜짐 목록에 보존
      if (!hadActivationMode) {
        state.activationMode = 'per-chat';
        for (const cid of Object.keys(state.chatBgCache)) {
          if (!state.disabledChats[cid]) state.enabledChats[cid] = true;
        }
        saveState(true);
      } else if (!remoteObj || Object.keys(remoteObj).length === 0) {
        saveState(true);
      }
    }
  } catch (err) {
    logWarn('설정 로드 실패:', err);
  }
}

function saveState(immediate = false) {
  try {
    localStorage.setItem('cgbg-director-v1', JSON.stringify(state));
  } catch (_) {}
  if (!M?.storage) return;
  if (saveTimer) clearTimeout(saveTimer);
  const flush = () => {
    saveTimer = null;
    const payload = {
      enabled: state.enabled,
      activationMode: state.activationMode,
      autoPreserveUploadNames: state.autoPreserveUploadNames,
      primaryConnectionId: state.primaryConnectionId,
      fallbackConnectionId: state.fallbackConnectionId,
      visionConnectionId: state.visionConnectionId,
      requestTimeoutSec: state.requestTimeoutSec,
      onlyBackgroundTagged: state.onlyBackgroundTagged,
      eagerSwitch: state.eagerSwitch,
      persistToChatApi: state.persistToChatApi,
      fitMode: state.fitMode,
      focalY: state.focalY,
      dimOpacity: state.dimOpacity,
      blurPx: state.blurPx,
      imgOpacity: state.imgOpacity,
      fabPos: state.fabPos,
      enabledChats: trimMapObject(state.enabledChats, 200),
      disabledChats: trimMapObject(state.disabledChats, 200),
      chatConfigs: trimMapObject(state.chatConfigs, 150),
      excludedImages: state.excludedImages,
      nameOverrides: trimMapObject(state.nameOverrides, 2500),
      tagOverrides: trimMapObject(state.tagOverrides, 2500),
      chatBgCache: trimMapObject(state.chatBgCache, 120),
      messageBgMap: trimMapObject(state.messageBgMap, 250)
    };
    M.storage.patch(payload).catch(e => logWarn('스토리지 저장 실패:', e));
  };
  if (immediate) flush();
  else saveTimer = setTimeout(flush, 350);
}

function trimMapObject(obj, maxKeys) {
  if (!obj || typeof obj !== 'object') return {};
  const keys = Object.keys(obj);
  if (keys.length <= maxKeys) return obj;
  const next = {};
  for (const k of keys.slice(keys.length - maxKeys)) next[k] = obj[k];
  return next;
}

function getChatIdFromUrl() {
  try {
    const id = new URLSearchParams(location.search).get('chat') || '';
    return /^[\w-]{1,128}$/.test(id) ? id : null;
  } catch (_) {
    return null;
  }
}

function isEnabledForChat(chatId) {
  if (!state.enabled || !chatId) return false;
  if (state.activationMode === 'per-chat') {
    return !!state.enabledChats?.[chatId];
  }
  return !state.disabledChats?.[chatId];
}

function setChatEnabled(chatId, on) {
  if (!chatId) return;
  if (state.activationMode === 'per-chat') {
    if (on) state.enabledChats[chatId] = true;
    else delete state.enabledChats[chatId];
  } else {
    if (on) delete state.disabledChats[chatId];
    else state.disabledChats[chatId] = true;
  }
}

function getEffectiveVisualConfig(chatId = activeChatId) {
  const custom = chatId ? state.chatConfigs?.[chatId] : null;
  if (custom && typeof custom === 'object') {
    return {
      isCustom: true,
      fitMode: custom.fitMode ?? state.fitMode ?? 'cover',
      focalY: Number(custom.focalY ?? state.focalY ?? 22),
      dimOpacity: Number(custom.dimOpacity ?? state.dimOpacity ?? 24),
      blurPx: Number(custom.blurPx ?? state.blurPx ?? 0),
      imgOpacity: Number(custom.imgOpacity ?? state.imgOpacity ?? 100),
      eagerSwitch: custom.eagerSwitch ?? state.eagerSwitch ?? false
    };
  }
  return {
    isCustom: false,
    fitMode: state.fitMode ?? 'cover',
    focalY: Number(state.focalY ?? 22),
    dimOpacity: Number(state.dimOpacity ?? 24),
    blurPx: Number(state.blurPx ?? 0),
    imgOpacity: Number(state.imgOpacity ?? 100),
    eagerSwitch: !!state.eagerSwitch
  };
}

function updateVisualSetting(key, value, chatId = activeChatId) {
  if (chatId && state.chatConfigs?.[chatId]) {
    state.chatConfigs[chatId][key] = value;
  } else {
    state[key] = value;
  }
}

function extractErrorDetail(rawBody, status) {
  if (!rawBody) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(rawBody);
    const msg =
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.message ||
      (Array.isArray(parsed?.details) ? parsed.details.join('; ') : '') ||
      (Array.isArray(parsed?.issues) ? parsed.issues.map(i => `${(i.path || []).join('.')}: ${i.message}`).join('; ') : '');
    if (msg) return `HTTP ${status}: ${String(msg).slice(0, 180)}`;
  } catch (_) {}
  const plain = String(rawBody).replace(/\s+/g, ' ').trim();
  return plain ? `HTTP ${status}: ${plain.slice(0, 180)}` : `HTTP ${status}`;
}

async function fetchJson(url, init = {}) {
  const headers = { Accept: 'application/json', ...(init.headers || {}) };
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') {
    headers['x-marinara-csrf'] = '1';
    if (init.body && !(init.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
  }
  const res = await apiFetch(url, { credentials: 'same-origin', ...init, headers });
  if (!res.ok) {
    let bodyText = '';
    try {
      bodyText = await res.text();
    } catch (_) {}
    const err = new Error(extractErrorDetail(bodyText, res.status));
    err.status = res.status;
    err.body = bodyText;
    throw err;
  }
  return res.json();
}

async function loadConnections(force = false) {
  if (!force && connectionsCache.length > 0) return connectionsCache;
  try {
    const data = await fetchJson('/api/connections');
    connectionsCache = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  } catch (err) {
    logWarn('연결 목록 조회 실패:', err);
  }
  return connectionsCache;
}

async function loadCharacters(force = false) {
  if (!force && charactersCache.length > 0) return charactersCache;
  try {
    const data = await fetchJson('/api/characters');
    const list = Array.isArray(data)
      ? data
      : (Array.isArray(data?.items) ? data.items : (Array.isArray(data?.characters) ? data.characters : []));
    charactersCache = list.map(c => ({
      id: c.id,
      name: c.name || c.characterName || c.data?.name || c.card?.data?.name || '',
      avatar: c.avatarUrl || c.avatarPath || ''
    }));
    for (const item of charactersCache) {
      if (!item.name) {
        if (activeChatData?.characterIds?.length === 1 && activeChatData.characterIds[0] === item.id && activeChatData.name) {
          item.name = activeChatData.name;
        } else {
          item.name = item.id.slice(0, 8);
        }
      }
    }
  } catch (err) {
    logWarn('캐릭터 목록 조회 실패:', err);
  }
  return charactersCache;
}

async function loadCharacterGallery(charId, force = false) {
  if (!charId) return [];
  const cached = galleryCache.get(charId);
  if (!force && cached && Date.now() - cached.at < 25000) return cached.items;
  const data = await fetchJson(`/api/characters/${encodeURIComponent(charId)}/gallery`);
  const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  galleryCache.set(charId, { at: Date.now(), items });
  return items;
}

function cleanKoreanFilename(rawFilename, relativePath = '') {
  const baseName = String(rawFilename || '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .normalize('NFC')
    .trim();
  if (!relativePath) return baseName;
  const parts = String(relativePath).replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 3) {
    const parentDir = parts[parts.length - 2].normalize('NFC').trim();
    if (parentDir && !baseName.includes(parentDir)) {
      return `${parentDir}_${baseName}`;
    }
  }
  return baseName;
}

function rawFileStem(item) {
  const raw = String(item?.filePath || item?.url || '');
  const seg = raw.split('/').pop()?.split('?')[0] || item?.id || 'image';
  return decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, '');
}

function effectiveDescription(item) {
  const override = state.tagOverrides?.[item.id];
  const raw = (override !== undefined && override !== '') ? override : (item?.description || '');
  return String(raw).replace(/\s+/g, ' ').trim();
}

function explicitName(item) {
  const ov = state.nameOverrides?.[item?.id];
  if (ov && String(ov).trim()) return String(ov).trim();
  if (item?.customName && String(item.customName).trim()) return String(item.customName).trim();
  return '';
}

function fileLabel(item) {
  const named = explicitName(item);
  if (named) return named;

  const stem = rawFileStem(item);
  if (!NANOID_LIKE_RE.test(stem)) return stem;

  const desc = effectiveDescription(item);
  if (desc) {
    const shortTitle = desc.split(/[,|\n]/)[0].trim().slice(0, 32);
    if (shortTitle) return shortTitle;
  }
  return stem;
}

function stripThinking(text) {
  if (!text) return '';
  let cleaned = String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');
  if (/<think(?:ing)?>/i.test(cleaned)) {
    cleaned = cleaned.replace(/<think(?:ing)?>[\s\S]*$/i, '');
  }
  return cleaned.trim();
}

function isLikelyVisionConnection(conn) {
  if (!conn) return false;
  if (conn.imageInput === 'reads') return true;
  if (conn.imageInput === 'text') return false;
  return /\bvl\b|vision|gemma-4|gemini|pixtral|gpt-4o|gpt-4\.1|claude-3|claude-sonnet-4|claude-opus-4|qwen.*vl|llava|internvl/i.test(
    `${conn.model || ''} ${conn.name || ''}`
  );
}

// ---------- 업로드 시 원본 한글 파일명 자동 보존 & PC 원본 파일 시각 매칭 복구 ----------

async function applyRecoveredNameToGalleryItem(charId, item, cleanName, { updateEmptyDesc = true } = {}) {
  if (!item?.id || !cleanName) return;
  state.nameOverrides[item.id] = cleanName;
  const currentDesc = effectiveDescription(item);
  if (updateEmptyDesc && !currentDesc) {
    await saveGalleryItemDescription(charId, item.id, cleanName);
  } else {
    saveState(false);
  }
}

function extractUploadedItemFromResponse(json) {
  if (!json) return null;
  if (typeof json === 'object' && typeof json.id === 'string') return json;
  if (typeof json?.item === 'object' && typeof json.item.id === 'string') return json.item;
  if (Array.isArray(json) && json[0]?.id) return json[0];
  if (Array.isArray(json?.items) && json.items[0]?.id) return json.items[0];
  return null;
}

async function preserveUploadedFilename(charId, originalFilename, responseJson) {
  if (!state.autoPreserveUploadNames || !charId || !originalFilename) return;
  const cleanName = cleanKoreanFilename(originalFilename);
  if (!cleanName || NANOID_LIKE_RE.test(cleanName)) return;

  galleryCache.delete(charId);
  let targetItem = extractUploadedItemFromResponse(responseJson);
  if (!targetItem) {
    try {
      const items = await loadCharacterGallery(charId, true);
      if (items.length > 0) {
        const sorted = [...items].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        targetItem = sorted[0];
      }
    } catch (_) {}
  }
  if (targetItem?.id) {
    await applyRecoveredNameToGalleryItem(charId, targetItem, cleanName, { updateEmptyDesc: true });
    saveState(true);
    logInfo(`업로드 파일명 보존됨: ${cleanName} -> ${targetItem.id}`);
  }
}

const HASH_SIZE = 24;

async function computeVisualFingerprintFromBlob(blob) {
  const bmp = await createImageBitmap(blob);
  try {
    const aspect = (bmp.width || 1) / (bmp.height || 1);
    const canvas = document.createElement('canvas');
    canvas.width = HASH_SIZE;
    canvas.height = HASH_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#181820';
    ctx.fillRect(0, 0, HASH_SIZE, HASH_SIZE);
    ctx.drawImage(bmp, 0, 0, HASH_SIZE, HASH_SIZE);
    const rgba = ctx.getImageData(0, 0, HASH_SIZE, HASH_SIZE).data;
    const rgb = new Uint8Array(HASH_SIZE * HASH_SIZE * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    }
    return { rgb, aspect };
  } finally {
    if (typeof bmp.close === 'function') bmp.close();
  }
}

function fingerprintDistance(fpA, fpB) {
  if (Math.abs(fpA.aspect - fpB.aspect) > 0.08) return 999;
  const a = fpA.rgb;
  const b = fpB.rgb;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d < 0 ? -d : d;
  }
  return sum / a.length;
}

async function mapWithConcurrency(list, limit, worker) {
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (alive) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function matchLocalFilesToGallery(charId, fileList) {
  if (busyMatching || !charId || !fileList || fileList.length === 0) return;
  const imageFiles = Array.from(fileList).filter(f =>
    f && (f.type?.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name || ''))
  );
  if (imageFiles.length === 0) {
    setStatus('선택한 항목 중 이미지 파일이 없습니다.');
    return;
  }

  busyMatching = true;
  updateLauncherIndicators();
  if (renderModalBody) renderModalBody();

  try {
    setStatus('갤러리 목록 불러오는 중...');
    const galleryItems = await loadCharacterGallery(charId, true);
    if (galleryItems.length === 0) {
      setStatus('현재 캐릭터 갤러리에 등록된 이미지가 없습니다.');
      return;
    }

    let localDone = 0;
    setStatus(`PC 원본 이미지 지문 읽는 중 (0/${imageFiles.length})...`);
    const localEntries = (
      await mapWithConcurrency(imageFiles, 8, async file => {
        try {
          const fp = await computeVisualFingerprintFromBlob(file);
          const label = cleanKoreanFilename(file.name, file.webkitRelativePath || '');
          localDone++;
          if (localDone % 15 === 0 || localDone === imageFiles.length) {
            setStatus(`PC 원본 이미지 지문 읽는 중 (${localDone}/${imageFiles.length})...`);
          }
          return label ? { label, fp } : null;
        } catch (_) {
          localDone++;
          return null;
        }
      })
    ).filter(Boolean);

    let remoteDone = 0;
    setStatus(`서버 갤러리 이미지 대조 중 (0/${galleryItems.length})...`);
    const remoteEntries = (
      await mapWithConcurrency(galleryItems, 8, async item => {
        try {
          if (!isSafeSameOriginUrl(item.url)) return null;
          const res = await apiFetch(item.url, { credentials: 'same-origin' });
          if (!res.ok) return null;
          const blob = await res.blob();
          const fp = await computeVisualFingerprintFromBlob(blob);
          remoteDone++;
          if (remoteDone % 15 === 0 || remoteDone === galleryItems.length) {
            setStatus(`서버 갤러리 이미지 대조 중 (${remoteDone}/${galleryItems.length})...`);
          }
          return { item, fp };
        } catch (_) {
          remoteDone++;
          return null;
        }
      })
    ).filter(Boolean);

    const pairs = [];
    for (let r = 0; r < remoteEntries.length; r++) {
      for (let l = 0; l < localEntries.length; l++) {
        const dist = fingerprintDistance(remoteEntries[r].fp, localEntries[l].fp);
        if (dist <= 14.0) {
          pairs.push({ r, l, dist });
        }
      }
    }
    pairs.sort((a, b) => a.dist - b.dist);

    const usedRemote = new Set();
    const usedLocal = new Set();
    const matched = [];

    for (const p of pairs) {
      if (usedRemote.has(p.r) || usedLocal.has(p.l)) continue;
      usedRemote.add(p.r);
      usedLocal.add(p.l);
      matched.push({
        item: remoteEntries[p.r].item,
        label: localEntries[p.l].label,
        dist: p.dist
      });
    }

    if (matched.length === 0) {
      setStatus('일치하는 이미지를 찾지 못했습니다. 올바른 캐릭터 원본 폴더인지 확인해 주세요.');
      return;
    }

    setStatus(`매칭된 ${matched.length}장의 한글 이름을 저장하는 중...`);
    let saved = 0;
    await mapWithConcurrency(matched, 6, async m => {
      await applyRecoveredNameToGalleryItem(charId, m.item, m.label, { updateEmptyDesc: true });
      saved++;
      if (saved % 20 === 0) {
        setStatus(`한글 이름 저장 중 (${saved}/${matched.length})...`);
      }
    });

    saveState(true);
    setStatus(`한글 파일명 복구 완료: 갤러리 ${galleryItems.length}장 중 ${matched.length}장 매칭 성공!`);
  } catch (err) {
    logWarn('원본 파일명 매칭 오류:', err);
    setStatus(`파일명 매칭 실패: ${err.message || err}`);
  } finally {
    busyMatching = false;
    updateLauncherIndicators();
    if (renderModalBody) renderModalBody();
  }
}

// ---------- 배경 스테이지 렌더링 ----------

function findChatSurfaceElement() {
  const rpArea = document.querySelector('.rpg-chat-area.mari-chat-area, .mari-chat-area');
  if (rpArea) return rpArea;
  const existingBg = document.querySelector('img.mari-background');
  if (existingBg?.parentElement) return existingBg.parentElement;
  return null;
}

function applyStageCssVars(el = stageEl, chatId = activeChatId) {
  if (!el) return;
  const cfg = getEffectiveVisualConfig(chatId);
  el.dataset.fit = cfg.fitMode || 'cover';
  el.style.setProperty('--cgbg-focal-y', `${cfg.focalY}%`);
  el.style.setProperty('--cgbg-dim', String(cfg.dimOpacity / 100));
  el.style.setProperty('--cgbg-blur', `${cfg.blurPx}px`);
  el.style.setProperty('--cgbg-scale', cfg.blurPx > 0 ? '1.04' : '1');
  el.style.setProperty('--cgbg-opacity', String(cfg.imgOpacity / 100));
}

function ensureStageMounted() {
  if (!activeChatId || !isEnabledForChat(activeChatId)) {
    unmountStage();
    return null;
  }
  const host = findChatSurfaceElement();
  if (!host) return null;

  if (stageEl && stageHost === host && stageEl.isConnected && stageEl.dataset.chatId === activeChatId) {
    applyStageCssVars(stageEl, activeChatId);
    return stageEl;
  }

  unmountStage();
  stageHost = host;
  const computedPos = getComputedStyle(host).position;
  if (computedPos === 'static') host.style.position = 'relative';

  stageEl = document.createElement('div');
  stageEl.className = 'cgbg-stage';
  stageEl.dataset.chatId = activeChatId;

  blurLayer = document.createElement('img');
  blurLayer.className = 'cgbg-backdrop-blur';
  blurLayer.alt = '';

  layerA = document.createElement('img');
  layerA.className = 'cgbg-layer';
  layerA.alt = '';

  layerB = document.createElement('img');
  layerB.className = 'cgbg-layer';
  layerB.alt = '';

  const dimEl = document.createElement('div');
  dimEl.className = 'cgbg-dim';

  stageEl.append(blurLayer, layerA, layerB, dimEl);
  applyStageCssVars(stageEl, activeChatId);

  const overlay = host.querySelector(':scope > .rpg-overlay');
  const nativeBg = host.querySelector(':scope > img.mari-background');
  if (overlay) {
    host.insertBefore(stageEl, overlay);
  } else if (nativeBg && nativeBg.nextSibling) {
    host.insertBefore(stageEl, nativeBg.nextSibling);
  } else {
    host.insertBefore(stageEl, host.firstChild);
  }
  return stageEl;
}

function unmountStage() {
  if (stageHost) {
    delete stageHost.dataset.cgbgMounted;
    delete stageHost.dataset.cgbgHost;
  }
  if (stageEl?.parentNode) {
    stageEl.parentNode.removeChild(stageEl);
  }
  stageHost = null;
  stageEl = null;
  layerA = null;
  layerB = null;
  blurLayer = null;
  currentDisplayedUrl = '';
}

function clearChatGalleryBackground(chatId = activeChatId) {
  if (!chatId) return;
  delete state.chatBgCache[chatId];
  saveState(true);
  if (chatId === activeChatId) {
    unmountStage();
  }
}

function crossfadeToUrl(url, { persist = true, chatId = activeChatId } = {}) {
  if (!url || !isSafeSameOriginUrl(url) || !chatId || !isEnabledForChat(chatId)) return;
  if (chatId !== activeChatId) {
    state.chatBgCache[chatId] = url;
    saveState(false);
    return;
  }

  const stage = ensureStageMounted();
  state.chatBgCache[chatId] = url;
  saveState(false);

  if (persist && state.persistToChatApi) {
    fetchJson(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ background: url })
    }).catch(e => logWarn('채팅 배경 메타데이터 저장 생략:', e));
  }

  if (!stage || !layerA || !layerB) return;
  if (currentDisplayedUrl === url && (layerA.classList.contains('is-active') || layerB.classList.contains('is-active'))) {
    return;
  }

  const nextIdx = activeLayerIdx === 0 ? 1 : 0;
  const nextImg = nextIdx === 0 ? layerA : layerB;
  const prevImg = nextIdx === 0 ? layerB : layerA;
  const expectedChatId = chatId;

  const commitFade = () => {
    if (!stageEl || !stageHost || activeChatId !== expectedChatId) return;
    stageHost.dataset.cgbgMounted = '1';
    stageHost.dataset.cgbgHost = '1';
    if (blurLayer) {
      blurLayer.src = url;
      blurLayer.classList.add('is-active');
    }
    nextImg.classList.add('is-active');
    prevImg.classList.remove('is-active');
    activeLayerIdx = nextIdx;
    currentDisplayedUrl = url;
    if (modalEl && activeTab === 'gallery' && renderModalBody) renderModalBody();
  };

  nextImg.onload = commitFade;
  nextImg.onerror = () => logWarn('배경 이미지 로드 실패:', url);
  nextImg.src = url;
  if (nextImg.complete && nextImg.naturalWidth > 0) commitFade();
}

// ---------- AI 호출 및 주력·예비 폴백 ----------

async function callRawWithTimeout(connectionId, messages, parameters, timeoutMs) {
  const runId = crypto.randomUUID();
  let timer = null;
  try {
    const req = fetchJson('/api/generate/raw', {
      method: 'POST',
      body: JSON.stringify({
        connectionId,
        runId,
        streaming: false,
        messages,
        parameters
      })
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        fetchJson('/api/generate/raw/abort', {
          method: 'POST',
          body: JSON.stringify({ runId, connectionId })
        }).catch(() => {});
        reject(new Error('응답 시간 초과'));
      }, timeoutMs);
    });
    return await Promise.race([req, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function generateWithFallback(messages, parameters, { preferVision = false } = {}) {
  await loadConnections();
  const connMap = new Map(connectionsCache.map(c => [c.id, c]));
  const chain = [];

  const pushCandidate = id => {
    if (!id || chain.includes(id)) return;
    const c = connMap.get(id);
    if (preferVision && c?.imageInput === 'text') return;
    chain.push(id);
  };

  if (preferVision) {
    pushCandidate(state.visionConnectionId);
    pushCandidate(state.fallbackConnectionId);
    pushCandidate(state.primaryConnectionId);
  } else {
    pushCandidate(state.primaryConnectionId);
    pushCandidate(state.fallbackConnectionId);
  }

  if (chain.length === 0) {
    throw new Error('설정 탭에서 사용할 모델 연결을 먼저 선택해 주세요.');
  }

  const baseSec = Math.max(12, Math.min(90, Number(state.requestTimeoutSec) || 32));
  const timeoutMs = (preferVision ? Math.max(baseSec + 10, 40) : baseSec) * 1000;

  let firstVisionErr = null;
  let lastErr = null;

  for (let i = 0; i < chain.length; i++) {
    const connId = chain[i];
    try {
      const res = await callRawWithTimeout(connId, messages, parameters, timeoutMs);
      const text = stripThinking(res?.content || '');
      if (!text) throw new Error('빈 응답 (추론 토큰 한도 부족 또는 빈 출력)');
      return { text, usedConnectionId: connId, usedFallback: i > 0 };
    } catch (err) {
      if (i === 0) firstVisionErr = err;
      lastErr = err;
      logWarn(`모델 호출 실패 (${connId}, 단계 ${i + 1}/${chain.length}):`, err.message || err);
    }
  }
  throw (preferVision && firstVisionErr) ? firstVisionErr : (lastErr || new Error('모든 연결 호출 실패'));
}

// ---------- 매 턴 갤러리 배경 선택 ----------

async function buildChatCandidates(chatData) {
  const charIds = Array.isArray(chatData?.characterIds) ? chatData.characterIds.filter(Boolean) : [];
  if (charIds.length === 0) return [];
  await loadCharacters();
  const charNameMap = new Map(charactersCache.map(c => [c.id, c.name]));
  const multi = charIds.length > 1;
  const candidates = [];

  for (const cid of charIds) {
    let items = [];
    try {
      items = await loadCharacterGallery(cid);
    } catch (_) {
      continue;
    }
    const cName = charNameMap.get(cid) || '';
    for (const item of items) {
      if (!item?.url || !isSafeSameOriginUrl(item.url) || state.excludedImages?.[item.id]) continue;
      if (state.onlyBackgroundTagged && item.customKind !== 'background') continue;
      const title = fileLabel(item);
      const desc = effectiveDescription(item);
      candidates.push({
        id: item.id,
        charId: cid,
        charName: cName,
        url: item.url,
        label: multi && cName ? `[${cName}] ${title}` : title,
        desc: desc === title ? '' : desc
      });
    }
  }
  return candidates;
}

function parsePickedIndex(rawText, maxIndex) {
  const cleaned = stripThinking(rawText);
  try {
    const jsonMatch = cleaned.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const n = Number(parsed.pick ?? parsed.index ?? parsed.id);
      if (Number.isInteger(n) && n >= 0 && n <= maxIndex) return n;
    }
  } catch (_) {}
  const numMatch = cleaned.match(/(?:pick|선택|번호|#)\s*[:=]?\s*(\d{1,4})/i) || cleaned.match(/\b(\d{1,4})\b/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (Number.isInteger(n) && n >= 0 && n <= maxIndex) return n;
  }
  return null;
}

async function pickBackgroundForTurn(chatId, recentMessages, { manual = false } = {}) {
  if (!alive || !chatId) return;
  if (manual && !isEnabledForChat(chatId)) {
    setChatEnabled(chatId, true);
    saveState(true);
    updateLauncherIndicators();
  }
  if (!isEnabledForChat(chatId)) return;
  if (busyPicking) return;
  if (!state.primaryConnectionId && !state.fallbackConnectionId) {
    if (manual) setStatus('주력 또는 예비 모델을 먼저 설정해 주세요.');
    return;
  }

  busyPicking = true;
  updateLauncherIndicators();
  setStatus('대사 상황에 맞는 갤러리 배경 고르는 중...');

  try {
    const chatData = (activeChatData && activeChatData.id === chatId)
      ? activeChatData
      : await fetchJson(`/api/chats/${encodeURIComponent(chatId)}`);
    if (chatId === activeChatId) activeChatData = chatData;

    const candidates = await buildChatCandidates(chatData);
    if (candidates.length === 0) {
      setStatus('선택 가능한 캐릭터 갤러리 이미지가 없습니다.');
      return;
    }
    if (candidates.length === 1) {
      crossfadeToUrl(candidates[0].url, { chatId });
      setStatus(`배경 적용됨: ${candidates[0].label}`);
      return;
    }

    let msgs = Array.isArray(recentMessages) ? recentMessages : [];
    if (msgs.length === 0) {
      const fetched = await fetchJson(`/api/chats/${encodeURIComponent(chatId)}/messages?limit=4`);
      msgs = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.items) ? fetched.items : []);
    }
    const assistantMsg = [...msgs].reverse().find(m => m?.role === 'assistant' && m?.content);
    const userMsg = [...msgs].reverse().find(m => m?.role === 'user' && m?.content);
    if (!assistantMsg) {
      setStatus('분석할 캐릭터 응답 메시지가 아직 없습니다.');
      return;
    }

    const cfg = getEffectiveVisualConfig(chatId);
    const capped = candidates.slice(0, MAX_CANDIDATES);
    const currentIdx = capped.findIndex(c => c.url === currentDisplayedUrl) + 1;
    const catalogLines = capped.map((c, idx) => {
      const tagPart = c.desc ? ` | ${c.desc.slice(0, 110)}` : '';
      return `${idx + 1}. ${c.label}${tagPart}`;
    }).join('\n');

    const switchPolicy = cfg.eagerSwitch
      ? '이번 턴에 등장한 인물·감정·표정·상황에 가장 잘 어울리는 번호를 적극적으로 선택하라.'
      : `현재 적용된 배경 번호는 ${currentIdx || '없음'}이다. 등장인물·장소·감정·행동·분위기에 더 잘 맞는 이미지가 있으면 그 번호를 고르고, 기존 배경이 여전히 가장 자연스러우면 ${currentIdx || 1}을 선택하라.`;

    const promptMessages = [
      {
        role: 'system',
        content:
          '너는 비주얼 롤플레잉 채팅의 배경 일러스트 디렉터다. 최근 대화 장면에 등장하는 인물 이름, 표정, 감정, 자세, 의상, 장소, 분위기를 읽고 후보 목록에서 가장 어울리는 이미지 번호 하나를 골라라. 생각이나 부연 설명 없이 오직 JSON 한 줄만 출력하라. 형식: {"pick": 번호}'
      },
      {
        role: 'user',
        content:
          `${userMsg ? `[직전 유저 대사]\n${String(userMsg.content).slice(-420)}\n\n` : ''}` +
          `[이번 캐릭터 응답]\n${String(assistantMsg.content).slice(-1400)}\n\n` +
          `[캐릭터 갤러리 후보 목록 (총 ${capped.length}장)]\n${catalogLines}\n\n` +
          `${switchPolicy}\n반드시 1~${capped.length} 사이의 숫자로 {"pick": 번호} 한 줄만 출력하라.`
      }
    ];

    const { text, usedFallback } = await generateWithFallback(promptMessages, {
      temperature: 0.15,
      maxTokens: 512
    });

    const picked = parsePickedIndex(text, capped.length);
    if (!picked || picked < 1) {
      setStatus('선택 번호 파싱 생략 — 이전 배경 유지');
      return;
    }

    const chosen = capped[picked - 1];
    if (assistantMsg.id) {
      const swipeKey = `${assistantMsg.id}:${assistantMsg.activeSwipeIndex ?? 0}`;
      state.messageBgMap[swipeKey] = chosen.url;
    }
    crossfadeToUrl(chosen.url, { chatId });
    setStatus(`배경 전환 완료: #${picked} ${chosen.label}${usedFallback ? ' (예비 모델 사용)' : ''}`);
  } catch (err) {
    logWarn('턴 배경 선택 생략:', err);
    setStatus(`배경 선택 오류 (${err.message || '오류'}) — 이전 배경 유지`);
  } finally {
    busyPicking = false;
    updateLauncherIndicators();
  }
}

// ---------- 비전(VL) 상황 키워드 자동 생성 ----------

async function imageUrlToCompactDataUrl(url, maxDim = 768, quality = 0.82) {
  if (!isSafeSameOriginUrl(url)) throw new Error('허용되지 않은 이미지 경로');
  const res = await apiFetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`이미지 로드 실패 (${res.status})`);
  const blob = await res.blob();

  try {
    const bmp = await createImageBitmap(blob);
    const ratio = Math.min(1, maxDim / Math.max(bmp.width || 1, bmp.height || 1));
    const w = Math.max(1, Math.round(bmp.width * ratio));
    const h = Math.max(1, Math.round(bmp.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#181820';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    if (typeof bmp.close === 'function') bmp.close();
    return canvas.toDataURL('image/jpeg', quality);
  } catch (_) {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('이미지 변환 실패'));
      reader.readAsDataURL(blob);
    });
  }
}

async function saveGalleryItemDescription(charId, imageId, description) {
  const clean = String(description || '').trim();
  state.tagOverrides[imageId] = clean;
  saveState(false);

  try {
    await fetchJson(`/api/gallery-descriptions/character/${encodeURIComponent(imageId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ownerId: charId, description: clean })
    });
  } catch (err) {
    logWarn('마리나라 갤러리 설명 DB 저장 실패 (확장 로컬 오버라이드로 유지됨):', err);
  }

  const cached = galleryCache.get(charId);
  if (cached?.items) {
    const target = cached.items.find(it => it.id === imageId);
    if (target) target.description = clean;
  }
}

async function analyzeSingleGalleryImage(charId, charName, item) {
  if (!state.visionConnectionId && !state.primaryConnectionId && !state.fallbackConnectionId) {
    throw new Error('비전 분석에 사용할 모델 연결을 먼저 선택해 주세요.');
  }
  const dataUrl = await imageUrlToCompactDataUrl(item.url);
  const preservedTitle = explicitName(item);
  const titleHint = preservedTitle ? `\n원본 파일 제목: ${preservedTitle}` : '';

  const singleUserMessages = [
    {
      role: 'user',
      content:
        '너는 롤플레잉 캐릭터 갤러리의 상황 키워드 태깅 도우미다. 첨부된 일러스트를 보고 대화 장면에 매칭하기 좋은 핵심 한국어 키워드만 쉼표(,)로 구분해 한 줄(90자 이내)로 작성하라. 포함할 요소: 표정/감정, 행동/자세, 의상 특징, 장소/시간대/배경, 분위기. 번호, 마크다운, 따옴표, 서론이나 해설을 절대 쓰지 마라.\n\n' +
        `카드명: ${charName}${titleHint}\n이 이미지의 상황 키워드를 쉼표로 구분해 한 줄로 요약해 줘.`,
      images: [dataUrl]
    }
  ];

  const { text } = await generateWithFallback(
    singleUserMessages,
    {
      temperature: 0.2,
      maxTokens: 600
    },
    { preferVision: true }
  );

  let cleaned = stripThinking(text)
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^(?:키워드|설명|태그)\s*[:：-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);

  if (!cleaned) throw new Error('키워드를 추출하지 못했습니다.');
  if (preservedTitle && !cleaned.includes(preservedTitle)) {
    cleaned = `${preservedTitle}, ${cleaned}`.slice(0, 175);
  }
  await saveGalleryItemDescription(charId, item.id, cleaned);
  return cleaned;
}

function isDescriptionOnlyShortFilename(item) {
  const desc = effectiveDescription(item);
  if (!desc) return true;
  const named = explicitName(item);
  if (named && desc === named) return true;
  return false;
}

async function runBatchAutoTag(charId, { onlyEmpty = true } = {}) {
  if (batchJob.running || !charId) return;
  await loadCharacters();
  const charName = charactersCache.find(c => c.id === charId)?.name || '캐릭터';
  const items = await loadCharacterGallery(charId, true);
  const targets = items.filter(it => {
    if (!it?.url || !isSafeSameOriginUrl(it.url)) return false;
    if (!onlyEmpty) return true;
    return isDescriptionOnlyShortFilename(it);
  });

  if (targets.length === 0) {
    setStatus(onlyEmpty ? '상세 키워드가 비어 있는 이미지가 없습니다.' : '분석할 갤러리 이미지가 없습니다.');
    return;
  }

  batchJob = { running: true, abort: false, done: 0, total: targets.length, currentName: '' };
  if (renderModalBody) renderModalBody();

  let successCount = 0;
  let lastFailMsg = '';
  for (let i = 0; i < targets.length; i++) {
    if (!alive || batchJob.abort) break;
    const item = targets[i];
    batchJob.currentName = fileLabel(item);
    setStatus(`상황 키워드 생성 중 (${i + 1}/${targets.length}): ${batchJob.currentName}`);
    if (renderModalBody) renderModalBody();

    try {
      await analyzeSingleGalleryImage(charId, charName, item);
      successCount++;
    } catch (err) {
      lastFailMsg = err?.message || String(err);
      if (err?.status === 429 && !batchJob.abort) {
        setStatus(`무료 호출 한도(429) 대기 후 재시도 중... (${batchJob.currentName})`);
        await new Promise(r => setTimeout(r, 4200));
        try {
          await analyzeSingleGalleryImage(charId, charName, item);
          successCount++;
          lastFailMsg = '';
        } catch (retryErr) {
          lastFailMsg = retryErr?.message || String(retryErr);
          logWarn('재시도 실패:', retryErr);
        }
      } else {
        logWarn(`이미지 태깅 실패 (${batchJob.currentName}):`, err);
      }
    }

    batchJob.done = i + 1;
    if (renderModalBody) renderModalBody();

    if (i < targets.length - 1 && !batchJob.abort) {
      await new Promise(r => setTimeout(r, 1400));
    }
  }

  const aborted = batchJob.abort;
  batchJob.running = false;
  batchJob.abort = false;
  saveState(true);
  if (aborted) {
    setStatus(`자동 채우기 중단됨 (${successCount}/${targets.length}장 저장됨)`);
  } else if (successCount === 0 && lastFailMsg) {
    setStatus(`자동 채우기 실패: ${lastFailMsg}`);
  } else {
    setStatus(
      `상황 키워드 자동 채우기 완료 (${successCount}/${targets.length}장 성공${lastFailMsg ? ` · 일부 오류: ${lastFailMsg}` : ''})`
    );
  }
  if (renderModalBody) renderModalBody();
}

// ---------- SSE 스트림 및 갤러리 업로드(Fetch + XHR) 감지 ----------

function watchGenerateSseResponse(res, chatIdAtStart) {
  try {
    const contentType = res.headers?.get('content-type') || '';
    if (!contentType.includes('text/event-stream') || !res.body) return;
    const cloned = res.clone();
    const reader = cloned.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let triggered = false;

    (async () => {
      try {
        while (alive) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            let evt;
            try {
              evt = JSON.parse(raw);
            } catch (_) {
              continue;
            }
            if (
              evt?.type === 'message_saved' &&
              evt?.data?.role === 'assistant' &&
              typeof evt.remainingContent !== 'string'
            ) {
              const targetChat = evt.data.chatId || chatIdAtStart || getChatIdFromUrl();
              const turnKey = `${targetChat}:${evt.data.id || Date.now()}:${evt.data.content?.length || 0}`;
              if (targetChat && isEnabledForChat(targetChat) && turnKey !== lastHandledTurnKey) {
                lastHandledTurnKey = turnKey;
                triggered = true;
                pickBackgroundForTurn(targetChat, [evt.data]);
              }
            }
          }
        }
        if (!triggered && alive) {
          const targetChat = chatIdAtStart || getChatIdFromUrl();
          if (targetChat && isEnabledForChat(targetChat)) {
            const fetched = await fetchJson(`/api/chats/${encodeURIComponent(targetChat)}/messages?limit=4`);
            const msgs = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.items) ? fetched.items : []);
            const lastAssistant = [...msgs].reverse().find(m => m?.role === 'assistant' && m?.content);
            if (lastAssistant) {
              const turnKey = `${targetChat}:${lastAssistant.id}:${lastAssistant.content.length}`;
              if (turnKey !== lastHandledTurnKey) {
                lastHandledTurnKey = turnKey;
                pickBackgroundForTurn(targetChat, msgs);
              }
            }
          }
        }
      } catch (_) {}
    })();
  } catch (_) {}
}

function parseGalleryUploadCharId(pathname) {
  const m = String(pathname || '').match(/^\/api\/characters\/([^/]+)\/gallery\/upload\/?$/);
  if (!m || m[1] === 'personas') return null;
  return decodeURIComponent(m[1]);
}

function extractFilenameFromFormData(body) {
  if (!(body instanceof FormData)) return '';
  const f = body.get('file') || body.get('image');
  return (f && typeof f === 'object' && typeof f.name === 'string') ? f.name : '';
}

function installNetworkObservers() {
  const prevFetch = window.fetch;
  const wrappedFetch = async function (...args) {
    let uploadCharId = null;
    let uploadedFilename = '';
    try {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      const method = (args[1]?.method || args[0]?.method || 'GET').toUpperCase();
      if (method === 'POST' && alive && state.autoPreserveUploadNames) {
        const u = new URL(reqUrl, location.origin);
        if (u.origin === location.origin) {
          uploadCharId = parseGalleryUploadCharId(u.pathname);
          if (uploadCharId) {
            uploadedFilename = extractFilenameFromFormData(args[1]?.body);
          }
        }
      }
    } catch (_) {}

    const res = await prevFetch.apply(this, args);
    if (!alive) return res;

    try {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      const method = (args[1]?.method || args[0]?.method || 'GET').toUpperCase();
      if (method === 'POST') {
        const u = new URL(reqUrl, location.origin);
        if (u.origin === location.origin) {
          if (u.pathname === '/api/generate' || u.pathname === '/api/generate/retry-agents') {
            watchGenerateSseResponse(res, getChatIdFromUrl());
          } else if (uploadCharId && uploadedFilename && res.ok) {
            res.clone().json().then(json => {
              preserveUploadedFilename(uploadCharId, uploadedFilename, json);
            }).catch(() => {
              preserveUploadedFilename(uploadCharId, uploadedFilename, null);
            });
          }
        }
      }
    } catch (_) {}
    return res;
  };
  window.fetch = wrappedFetch;

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  const wrappedOpen = function (method, url, ...rest) {
    try {
      this.__cgbgMethod = String(method || 'GET').toUpperCase();
      this.__cgbgUrl = String(url || '');
    } catch (_) {}
    return origOpen.call(this, method, url, ...rest);
  };

  const wrappedSend = function (body) {
    try {
      if (alive && state.autoPreserveUploadNames && this.__cgbgMethod === 'POST' && body instanceof FormData) {
        const u = new URL(this.__cgbgUrl || '', location.origin);
        if (u.origin === location.origin) {
          const charId = parseGalleryUploadCharId(u.pathname);
          const fname = charId ? extractFilenameFromFormData(body) : '';
          if (charId && fname) {
            this.addEventListener('load', () => {
              if (!alive || this.status < 200 || this.status >= 300) return;
              let json = null;
              try {
                json = typeof this.response === 'object' && this.response
                  ? this.response
                  : JSON.parse(this.responseText || 'null');
              } catch (_) {}
              preserveUploadedFilename(charId, fname, json);
            }, { once: true });
          }
        }
      }
    } catch (_) {}
    return origSend.call(this, body);
  };

  XMLHttpRequest.prototype.open = wrappedOpen;
  XMLHttpRequest.prototype.send = wrappedSend;

  return () => {
    if (window.fetch === wrappedFetch) window.fetch = prevFetch;
    if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = origOpen;
    if (XMLHttpRequest.prototype.send === wrappedSend) XMLHttpRequest.prototype.send = origSend;
  };
}

let routeSyncSeq = 0;

async function syncCurrentChatRoute() {
  const cid = getChatIdFromUrl();
  updateLauncherIndicators();

  if (!cid) {
    activeChatId = null;
    activeChatData = null;
    unmountStage();
    return;
  }

  // 다른 채팅방으로 이동한 즉시 이전 채팅방의 배경 스테이지를 제거해 잔상(겹침)을 원천 차단
  if (cid !== activeChatId) {
    unmountStage();
    activeChatId = cid;
    activeChatData = null;
    const seq = ++routeSyncSeq;
    try {
      const chatObj = await fetchJson(`/api/chats/${encodeURIComponent(cid)}`);
      if (seq !== routeSyncSeq || cid !== getChatIdFromUrl()) return;
      activeChatData = chatObj;
      if (activeChatData?.characterIds?.[0]) {
        selectedCharId = activeChatData.characterIds[0];
      }
    } catch (err) {
      logWarn('채팅 정보 조회 실패:', err);
    }
    updateLauncherIndicators();
    if (modalEl && renderModalBody) renderModalBody();
  }

  if (!isEnabledForChat(cid)) {
    unmountStage();
    return;
  }

  const cachedUrl = state.chatBgCache?.[cid];
  const metaBg = activeChatData?.metadata?.background;
  const candidateUrl =
    (cachedUrl && urlBelongsToChatCharacters(cachedUrl, activeChatData) ? cachedUrl : '') ||
    (typeof metaBg === 'string' && metaBg.includes('/gallery/file/') && urlBelongsToChatCharacters(metaBg, activeChatData)
      ? metaBg
      : '');

  if (!candidateUrl) {
    // 이 채팅방에 아직 적용된 인물 갤러리 배경이 없으면 마리나라 원래 채팅방 배경을 그대로 노출
    unmountStage();
    return;
  }

  ensureStageMounted();
  if (candidateUrl !== currentDisplayedUrl) {
    crossfadeToUrl(candidateUrl, { persist: false, chatId: cid });
  } else {
    applyStageCssVars(stageEl, cid);
  }
}

// ---------- 플로팅 단일 런처 버튼 (드래그 이동 지원) ----------

let fabBtn = null;

function applyFabPosition(btn) {
  if (!btn) return;
  const right = Number.isFinite(state.fabPos?.right) ? state.fabPos.right : 14;
  const bottom = Number.isFinite(state.fabPos?.bottom) ? state.fabPos.bottom : 78;
  const clampedRight = Math.max(8, Math.min(window.innerWidth - 96, right));
  const clampedBottom = Math.max(8, Math.min(window.innerHeight - 44, bottom));
  btn.style.right = `${clampedRight}px`;
  btn.style.bottom = `${clampedBottom}px`;
}

function attachFabDragAndClick(btn) {
  let startX = 0;
  let startY = 0;
  let origRight = 14;
  let origBottom = 78;
  let moved = false;

  btn.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    startX = e.clientX;
    startY = e.clientY;
    const rect = btn.getBoundingClientRect();
    origRight = window.innerWidth - rect.right;
    origBottom = window.innerHeight - rect.bottom;
    moved = false;
    btn.setPointerCapture(e.pointerId);
  });

  btn.addEventListener('pointermove', e => {
    if (!btn.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    moved = true;
    state.fabPos = {
      right: Math.round(Math.max(8, Math.min(window.innerWidth - 96, origRight - dx))),
      bottom: Math.round(Math.max(8, Math.min(window.innerHeight - 44, origBottom - dy)))
    };
    applyFabPosition(btn);
  });

  btn.addEventListener('pointerup', e => {
    if (!btn.hasPointerCapture(e.pointerId)) return;
    btn.releasePointerCapture(e.pointerId);
    if (moved) {
      saveState(false);
    } else {
      openModal();
    }
  });
}

function ensureLaunchers() {
  const inChat = !!getChatIdFromUrl();
  if (inChat) {
    if (!fabBtn || !fabBtn.isConnected) {
      fabBtn = document.createElement('button');
      fabBtn.type = 'button';
      fabBtn.className = 'cgbg-fab';
      fabBtn.title = '갤러리 배경 디렉터 열기 (드래그하여 위치 이동 가능)';
      const dot = document.createElement('span');
      dot.className = 'cgbg-fab-dot';
      const txt = document.createElement('span');
      txt.textContent = '인물 배경';
      fabBtn.append(dot, txt);
      applyFabPosition(fabBtn);
      attachFabDragAndClick(fabBtn);
      document.body.appendChild(fabBtn);
    }
  } else if (fabBtn?.parentNode) {
    fabBtn.parentNode.removeChild(fabBtn);
    fabBtn = null;
  }

  updateLauncherIndicators();
}

function updateLauncherIndicators() {
  if (!fabBtn) return;
  const cid = getChatIdFromUrl();
  const active = cid ? isEnabledForChat(cid) : false;
  fabBtn.dataset.on = active ? '1' : '0';
  fabBtn.dataset.busy = (busyPicking || batchJob.running || busyMatching) ? '1' : '0';
}

function connectionOptionLabel(c) {
  const modelStr = c.model ? ` · ${c.model}` : '';
  const vlBadge = isLikelyVisionConnection(c) ? ' [VL]' : '';
  return `${c.name || c.provider || c.id}${modelStr}${vlBadge}`;
}

function buildConnectionSelect(currentValue, onChange, emptyLabel = '선택 안 함') {
  const sel = document.createElement('select');
  sel.className = 'cgbg-select';
  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = emptyLabel;
  sel.appendChild(emptyOpt);

  for (const c of connectionsCache) {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = connectionOptionLabel(c);
    if (c.id === currentValue) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.onchange = () => onChange(sel.value);
  return sel;
}

function closeModal() {
  if (modalEl?.parentNode) modalEl.parentNode.removeChild(modalEl);
  modalEl = null;
  renderModalBody = null;
}

async function openModal() {
  if (modalEl) {
    closeModal();
    return;
  }

  await Promise.all([loadConnections(true), loadCharacters(true)]);
  if (activeChatData?.characterIds?.[0]) {
    selectedCharId = activeChatData.characterIds[0];
  } else if (!selectedCharId) {
    selectedCharId = charactersCache[0]?.id || '';
  }

  const backdrop = document.createElement('div');
  backdrop.className = 'cgbg-backdrop';
  backdrop.onclick = e => {
    if (e.target === backdrop) closeModal();
  };

  const modal = document.createElement('div');
  modal.className = 'cgbg-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '갤러리 배경 디렉터');

  const header = document.createElement('div');
  header.className = 'cgbg-header';
  const title = document.createElement('div');
  title.className = 'cgbg-title';
  const roomTitle = activeChatData?.name ? ` — ${activeChatData.name}` : '';
  title.textContent = `갤러리 배경 디렉터 v1.0.4${roomTitle}`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'cgbg-close';
  closeBtn.textContent = '✕';
  closeBtn.onclick = closeModal;
  header.append(title, closeBtn);

  const tabs = document.createElement('div');
  tabs.className = 'cgbg-tabs';
  const tabSettings = document.createElement('button');
  tabSettings.type = 'button';
  tabSettings.className = 'cgbg-tab';
  tabSettings.textContent = '채팅방 · 모델 설정';
  const tabGallery = document.createElement('button');
  tabGallery.type = 'button';
  tabGallery.className = 'cgbg-tab';
  tabGallery.textContent = '갤러리 한글 이름 · 상황 키워드 관리';

  const body = document.createElement('div');
  body.className = 'cgbg-body';

  const updateTabs = () => {
    tabSettings.classList.toggle('is-active', activeTab === 'settings');
    tabGallery.classList.toggle('is-active', activeTab === 'gallery');
  };

  tabSettings.onclick = () => {
    activeTab = 'settings';
    updateTabs();
    renderBody();
  };
  tabGallery.onclick = () => {
    activeTab = 'gallery';
    updateTabs();
    renderBody();
  };
  tabs.append(tabSettings, tabGallery);

  async function renderBody() {
    if (!body.isConnected) return;
    body.replaceChildren();

    const statusBox = document.createElement('div');
    statusBox.className = 'cgbg-status';
    const statusSpan = document.createElement('span');
    statusSpan.setAttribute('data-cgbg-status', '1');
    statusSpan.textContent = statusText;
    statusBox.appendChild(statusSpan);

    if (activeChatId) {
      const btnGroup = document.createElement('div');
      btnGroup.className = 'cgbg-row-left';

      if (state.chatBgCache?.[activeChatId] || currentDisplayedUrl) {
        const clearBgBtn = document.createElement('button');
        clearBgBtn.type = 'button';
        clearBgBtn.className = 'cgbg-btn cgbg-btn-sm';
        clearBgBtn.textContent = '원래 채팅 배경으로 복원';
        clearBgBtn.onclick = () => {
          clearChatGalleryBackground(activeChatId);
          setStatus('이 채팅방의 인물 배경 덮어쓰기를 해제했습니다.');
          renderBody();
        };
        btnGroup.appendChild(clearBgBtn);
      }

      const repickBtn = document.createElement('button');
      repickBtn.type = 'button';
      repickBtn.className = 'cgbg-btn cgbg-btn-primary cgbg-btn-sm';
      repickBtn.textContent = '지금 턴 배경 즉시 선택';
      repickBtn.disabled = busyPicking;
      repickBtn.onclick = async () => {
        await pickBackgroundForTurn(activeChatId, null, { manual: true });
        if (renderModalBody) renderModalBody();
      };
      btnGroup.appendChild(repickBtn);
      statusBox.appendChild(btnGroup);
    }
    body.appendChild(statusBox);

    if (activeTab === 'settings') {
      renderSettingsTab(body);
    } else {
      await renderGalleryTab(body);
    }
  }

  renderModalBody = renderBody;
  updateTabs();
  modal.append(header, tabs, body);
  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);
  modalEl = backdrop;
  renderBody();
}

function mkSliderRow(label, min, max, value, unit, onInput) {
  const row = document.createElement('div');
  row.className = 'cgbg-slider-row';
  const lb = document.createElement('span');
  lb.textContent = label;
  const rg = document.createElement('input');
  rg.type = 'range';
  rg.min = String(min);
  rg.max = String(max);
  rg.value = String(value);
  const valSpan = document.createElement('span');
  valSpan.style.textAlign = 'right';
  valSpan.textContent = `${value}${unit}`;
  rg.oninput = () => {
    const n = Number(rg.value);
    valSpan.textContent = `${n}${unit}`;
    onInput(n);
  };
  row.append(lb, rg, valSpan);
  return row;
}

function renderSettingsTab(container) {
  const mkSwitch = (labelText, checked, onToggle) => {
    const lbl = document.createElement('label');
    lbl.className = 'cgbg-switch';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = !!checked;
    inp.onchange = () => onToggle(inp.checked);
    const sp = document.createElement('span');
    sp.textContent = labelText;
    lbl.append(inp, sp);
    return lbl;
  };

  // 1. 채팅방별 활성화 카드
  const actCard = document.createElement('div');
  actCard.className = 'cgbg-card';
  const actTitle = document.createElement('div');
  actTitle.className = 'cgbg-card-title';
  actTitle.textContent = activeChatData?.name
    ? `채팅방별 동작 설정 (현재 방: ${activeChatData.name})`
    : '채팅방별 동작 설정';
  actCard.appendChild(actTitle);

  if (activeChatId) {
    actCard.appendChild(
      mkSwitch('이 채팅방에서 캐릭터 갤러리 자동 배경 사용', isEnabledForChat(activeChatId), val => {
        setChatEnabled(activeChatId, val);
        saveState(true);
        syncCurrentChatRoute();
        updateLauncherIndicators();
      })
    );
  }

  const modeField = document.createElement('div');
  modeField.className = 'cgbg-field';
  const modeLbl = document.createElement('div');
  modeLbl.className = 'cgbg-label';
  modeLbl.textContent = '새 채팅방 기본 작동 방식';
  const modeSel = document.createElement('select');
  modeSel.className = 'cgbg-select';
  for (const [val, txt] of [
    ['per-chat', '채팅방별 개별 켜기 (내가 켠 채팅방에서만 인물 배경 작동 · 다른 방은 원래 배경 유지)'],
    ['all-except', '모든 채팅방 기본 켜기 (꺼 둔 채팅방만 제외)']
  ]) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = txt;
    if (state.activationMode === val) o.selected = true;
    modeSel.appendChild(o);
  }
  modeSel.onchange = () => {
    state.activationMode = modeSel.value;
    saveState(true);
    syncCurrentChatRoute();
    if (renderModalBody) renderModalBody();
  };
  modeField.append(modeLbl, modeSel);
  actCard.appendChild(modeField);

  actCard.appendChild(
    mkSwitch('마리나라 갤러리에 이미지 업로드 시 원본 한글 파일명 자동 보존', state.autoPreserveUploadNames, val => {
      state.autoPreserveUploadNames = val;
      saveState(true);
    })
  );

  actCard.appendChild(
    mkSwitch("갤러리에서 '배경(background)' 태그가 붙은 이미지만 후보로 제한", state.onlyBackgroundTagged, val => {
      state.onlyBackgroundTagged = val;
      saveState(true);
    })
  );

  const fabResetRow = document.createElement('div');
  fabResetRow.className = 'cgbg-row';
  const fabHint = document.createElement('span');
  fabHint.className = 'cgbg-hint';
  fabHint.textContent = '채팅방의 [인물 배경] 플로팅 버튼은 드래그하여 원하는 위치로 옮길 수 있습니다.';
  const fabResetBtn = document.createElement('button');
  fabResetBtn.type = 'button';
  fabResetBtn.className = 'cgbg-btn cgbg-btn-sm';
  fabResetBtn.textContent = '버튼 위치 초기화';
  fabResetBtn.onclick = () => {
    state.fabPos = null;
    applyFabPosition(fabBtn);
    saveState(true);
    setStatus('플로팅 버튼 위치를 기본값으로 초기화했습니다.');
  };
  fabResetRow.append(fabHint, fabResetBtn);
  actCard.appendChild(fabResetRow);

  container.appendChild(actCard);

  // 2. 인물 구도 및 가독성 보정 (채팅방별 독립 설정 지원)
  const cfg = getEffectiveVisualConfig(activeChatId);
  const viewCard = document.createElement('div');
  viewCard.className = 'cgbg-card';
  const viewTitle = document.createElement('div');
  viewTitle.className = 'cgbg-card-title';
  viewTitle.textContent = cfg.isCustom
    ? '이 채팅방 전용 인물 구도 · 밝기 설정'
    : '인물 구도 · 밝기 설정 (기본값)';
  viewCard.appendChild(viewTitle);

  if (activeChatId) {
    viewCard.appendChild(
      mkSwitch('이 채팅방만의 구도·밝기·전환 성향을 다른 방과 별도로 저장', cfg.isCustom, val => {
        if (val) {
          const cur = getEffectiveVisualConfig(activeChatId);
          state.chatConfigs[activeChatId] = {
            fitMode: cur.fitMode,
            focalY: cur.focalY,
            dimOpacity: cur.dimOpacity,
            blurPx: cur.blurPx,
            imgOpacity: cur.imgOpacity,
            eagerSwitch: cur.eagerSwitch
          };
        } else {
          delete state.chatConfigs[activeChatId];
        }
        saveState(true);
        applyStageCssVars(stageEl, activeChatId);
        if (renderModalBody) renderModalBody();
      })
    );
  }

  viewCard.appendChild(
    mkSwitch('매 턴마다 적극적으로 다른 이미지로 전환 (끄면 분위기 유지 시 현재 배경 유지)', cfg.eagerSwitch, val => {
      updateVisualSetting('eagerSwitch', val, activeChatId);
      saveState(true);
    })
  );

  const fitField = document.createElement('div');
  fitField.className = 'cgbg-field';
  const fitLbl = document.createElement('div');
  fitLbl.className = 'cgbg-label';
  fitLbl.textContent = '일러스트 화면 맞춤 방식';
  const fitSel = document.createElement('select');
  fitSel.className = 'cgbg-select';
  for (const [val, txt] of [
    ['cover', '화면 꽉 채우기 (모바일·정방형 추천, 세로 초점으로 얼굴 맞춤)'],
    ['contain-blur', '세로 일러스트 전체 보기 + 양옆 은은한 블러 채움 (PC 와이드 모니터 추천)']
  ]) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = txt;
    if (cfg.fitMode === val) o.selected = true;
    fitSel.appendChild(o);
  }
  fitSel.onchange = () => {
    updateVisualSetting('fitMode', fitSel.value, activeChatId);
    applyStageCssVars(stageEl, activeChatId);
    saveState(true);
  };
  fitField.append(fitLbl, fitSel);
  viewCard.appendChild(fitField);

  viewCard.append(
    mkSliderRow('세로 초점(얼굴)', 0, 100, cfg.focalY, '%', n => {
      updateVisualSetting('focalY', n, activeChatId);
      applyStageCssVars(stageEl, activeChatId);
      saveState(false);
    }),
    mkSliderRow('어둡기(가독성)', 0, 75, cfg.dimOpacity, '%', n => {
      updateVisualSetting('dimOpacity', n, activeChatId);
      applyStageCssVars(stageEl, activeChatId);
      saveState(false);
    }),
    mkSliderRow('배경 흐리기', 0, 16, cfg.blurPx, 'px', n => {
      updateVisualSetting('blurPx', n, activeChatId);
      applyStageCssVars(stageEl, activeChatId);
      saveState(false);
    }),
    mkSliderRow('일러스트 투명도', 20, 100, cfg.imgOpacity, '%', n => {
      updateVisualSetting('imgOpacity', n, activeChatId);
      applyStageCssVars(stageEl, activeChatId);
      saveState(false);
    })
  );

  container.appendChild(viewCard);

  // 3. AI 모델 선택 카드
  const modelCard = document.createElement('div');
  modelCard.className = 'cgbg-card';
  const modelTitle = document.createElement('div');
  modelTitle.className = 'cgbg-card-title';
  modelTitle.textContent = 'AI 모델 연결 선택 (주력 · 예비 폴백 · 비전 태깅)';
  modelCard.appendChild(modelTitle);

  const grid = document.createElement('div');
  grid.className = 'cgbg-grid-2';

  const fPrimary = document.createElement('div');
  fPrimary.className = 'cgbg-field';
  const lPrimary = document.createElement('div');
  lPrimary.className = 'cgbg-label';
  lPrimary.textContent = '주력 배경 선택 모델 (매 턴 빠른 텍스트 선택)';
  fPrimary.append(
    lPrimary,
    buildConnectionSelect(state.primaryConnectionId, val => {
      state.primaryConnectionId = val;
      saveState(true);
    }, '주력 연결 프로필 선택...')
  );

  const fFallback = document.createElement('div');
  fFallback.className = 'cgbg-field';
  const lFallback = document.createElement('div');
  lFallback.className = 'cgbg-label';
  lFallback.textContent = '예비(폴백) 배경 선택 모델 (429 한도·지연 시 자동 전환)';
  fFallback.append(
    lFallback,
    buildConnectionSelect(state.fallbackConnectionId, val => {
      state.fallbackConnectionId = val;
      saveState(true);
    }, '예비 연결 사용 안 함')
  );

  grid.append(fPrimary, fFallback);
  modelCard.appendChild(grid);

  const fVision = document.createElement('div');
  fVision.className = 'cgbg-field';
  const lVision = document.createElement('div');
  lVision.className = 'cgbg-label';
  lVision.textContent = '상황 키워드 자동 채우기용 비전(VL) 모델 (이미지 인식 지원 연결)';
  fVision.append(
    lVision,
    buildConnectionSelect(state.visionConnectionId, val => {
      state.visionConnectionId = val;
      saveState(true);
    }, '비전 모델 선택 (미선택 시 예비/주력 연결 순서로 호출)')
  );
  modelCard.appendChild(fVision);

  modelCard.appendChild(
    mkSliderRow('모델 최대 대기시간', 15, 75, state.requestTimeoutSec || 32, '초', n => {
      state.requestTimeoutSec = n;
      saveState(false);
    })
  );

  container.appendChild(modelCard);
}

async function renderGalleryTab(container) {
  const topCard = document.createElement('div');
  topCard.className = 'cgbg-card';

  const charRow = document.createElement('div');
  charRow.className = 'cgbg-row';

  const charSel = document.createElement('select');
  charSel.className = 'cgbg-select';
  charSel.style.flex = '1';
  if (charactersCache.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '등록된 캐릭터가 없습니다';
    charSel.appendChild(o);
  } else {
    for (const c of charactersCache) {
      const o = document.createElement('option');
      o.value = c.id;
      const inCurrent = activeChatData?.characterIds?.includes(c.id) ? ' (현재 채팅)' : '';
      o.textContent = `${c.name}${inCurrent}`;
      if (c.id === selectedCharId) o.selected = true;
      charSel.appendChild(o);
    }
  }
  charSel.onchange = () => {
    selectedCharId = charSel.value;
    if (renderModalBody) renderModalBody();
  };

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'cgbg-btn';
  refreshBtn.textContent = '새로고침';
  refreshBtn.onclick = async () => {
    galleryCache.delete(selectedCharId);
    if (renderModalBody) renderModalBody();
  };

  charRow.append(charSel, refreshBtn);
  topCard.appendChild(charRow);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.accept = 'image/*';
  fileInput.style.display = 'none';
  fileInput.onchange = () => {
    if (fileInput.files?.length) matchLocalFilesToGallery(selectedCharId, fileInput.files);
  };

  const folderInput = document.createElement('input');
  folderInput.type = 'file';
  folderInput.multiple = true;
  folderInput.setAttribute('webkitdirectory', '');
  folderInput.style.display = 'none';
  folderInput.onchange = () => {
    if (folderInput.files?.length) matchLocalFilesToGallery(selectedCharId, folderInput.files);
  };

  const matchRow = document.createElement('div');
  matchRow.className = 'cgbg-row';

  const matchLeft = document.createElement('div');
  matchLeft.className = 'cgbg-row-left';

  const matchFilesBtn = document.createElement('button');
  matchFilesBtn.type = 'button';
  matchFilesBtn.className = 'cgbg-btn cgbg-btn-accent';
  matchFilesBtn.textContent = 'PC 원본 파일 선택해 한글 이름 복구';
  matchFilesBtn.disabled = busyMatching || batchJob.running || !selectedCharId;
  matchFilesBtn.onclick = () => fileInput.click();

  const matchFolderBtn = document.createElement('button');
  matchFolderBtn.type = 'button';
  matchFolderBtn.className = 'cgbg-btn cgbg-btn-accent';
  matchFolderBtn.textContent = 'PC 원본 폴더 통째로 한글 이름 복구';
  matchFolderBtn.disabled = busyMatching || batchJob.running || !selectedCharId;
  matchFolderBtn.onclick = () => folderInput.click();

  matchLeft.append(fileInput, folderInput, matchFilesBtn, matchFolderBtn);
  matchRow.appendChild(matchLeft);
  topCard.appendChild(matchRow);

  const actionRow = document.createElement('div');
  actionRow.className = 'cgbg-row';

  const actionLeft = document.createElement('div');
  actionLeft.className = 'cgbg-row-left';

  const autoEmptyBtn = document.createElement('button');
  autoEmptyBtn.type = 'button';
  autoEmptyBtn.className = 'cgbg-btn cgbg-btn-primary';
  autoEmptyBtn.textContent = '빈 상황 키워드 자동 채우기 (VL)';
  autoEmptyBtn.disabled = batchJob.running || busyMatching || !selectedCharId;
  autoEmptyBtn.onclick = () => runBatchAutoTag(selectedCharId, { onlyEmpty: true });

  const autoAllBtn = document.createElement('button');
  autoAllBtn.type = 'button';
  autoAllBtn.className = 'cgbg-btn';
  autoAllBtn.textContent = '전체 키워드 다시 생성';
  autoAllBtn.disabled = batchJob.running || busyMatching || !selectedCharId;
  autoAllBtn.onclick = () => runBatchAutoTag(selectedCharId, { onlyEmpty: false });

  actionLeft.append(autoEmptyBtn, autoAllBtn);

  if (batchJob.running) {
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'cgbg-btn cgbg-btn-danger';
    stopBtn.textContent = '중단';
    stopBtn.onclick = () => {
      batchJob.abort = true;
      setStatus('현재 이미지 완료 후 중단합니다...');
    };
    actionLeft.appendChild(stopBtn);
  }
  actionRow.appendChild(actionLeft);
  topCard.appendChild(actionRow);

  if (batchJob.running && batchJob.total > 0) {
    const progWrap = document.createElement('div');
    progWrap.className = 'cgbg-progress';
    const progBar = document.createElement('div');
    progBar.className = 'cgbg-progress-bar';
    progBar.style.width = `${Math.round((batchJob.done / batchJob.total) * 100)}%`;
    progWrap.appendChild(progBar);
    topCard.appendChild(progWrap);
  }

  const hint = document.createElement('div');
  hint.className = 'cgbg-hint';
  hint.textContent = '이미 올라간 무작위 영어 ID 이미지들도 PC 원본 이미지 파일/폴더만 선택하면 서버 재업로드나 AI 호출 없이 브라우저에서 이미지 모양을 대조해 몇 초 만에 원래 한글 파일명을 복구합니다.';
  topCard.appendChild(hint);

  const filterRow = document.createElement('div');
  filterRow.className = 'cgbg-row';

  const searchInp = document.createElement('input');
  searchInp.type = 'text';
  searchInp.className = 'cgbg-input';
  searchInp.style.flex = '1';
  searchInp.placeholder = '이미지 한글 이름 또는 키워드 검색...';
  searchInp.value = gallerySearchQuery;

  const emptyFilterLbl = document.createElement('label');
  emptyFilterLbl.className = 'cgbg-switch';
  const emptyFilterChk = document.createElement('input');
  emptyFilterChk.type = 'checkbox';
  emptyFilterChk.checked = galleryOnlyEmptyFilter;
  const emptyFilterTxt = document.createElement('span');
  emptyFilterTxt.textContent = '미작성만 보기';
  emptyFilterLbl.append(emptyFilterChk, emptyFilterTxt);

  filterRow.append(searchInp, emptyFilterLbl);
  topCard.appendChild(filterRow);

  container.appendChild(topCard);

  if (!selectedCharId) return;

  let items = [];
  try {
    items = await loadCharacterGallery(selectedCharId);
  } catch (err) {
    const errDiv = document.createElement('div');
    errDiv.className = 'cgbg-hint';
    errDiv.textContent = `갤러리 조회 실패: ${err.message || err}`;
    container.appendChild(errDiv);
    return;
  }

  if (items.length === 0) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'cgbg-card';
    emptyDiv.textContent = '이 캐릭터의 갤러리에 등록된 이미지가 없습니다. 캐릭터 시트 → 갤러리 탭에 일러스트를 추가해 주세요.';
    container.appendChild(emptyDiv);
    return;
  }

  const charName = charactersCache.find(c => c.id === selectedCharId)?.name || '캐릭터';
  const listWrap = document.createElement('div');
  listWrap.className = 'cgbg-gallery-list';
  container.appendChild(listWrap);

  const renderFilteredItems = () => {
    listWrap.replaceChildren();
    const q = gallerySearchQuery.trim().toLowerCase();
    const filtered = items.filter(it => {
      if (!isSafeSameOriginUrl(it?.url)) return false;
      const lbl = fileLabel(it);
      const desc = effectiveDescription(it);
      if (galleryOnlyEmptyFilter && !isDescriptionOnlyShortFilename(it)) return false;
      if (!q) return true;
      return lbl.toLowerCase().includes(q) || desc.toLowerCase().includes(q);
    });

    const countHint = document.createElement('div');
    countHint.className = 'cgbg-hint';
    countHint.textContent = `표시 중: ${filtered.length}장 / 전체 ${items.length}장 (매 턴 최대 ${MAX_CANDIDATES}장 후보 비교)`;
    listWrap.appendChild(countHint);

    for (const item of filtered) {
      const excluded = !!state.excludedImages?.[item.id];
      const isCurrent = item.url && item.url === currentDisplayedUrl;

      const row = document.createElement('div');
      row.className = 'cgbg-gal-item';
      if (excluded) row.classList.add('is-excluded');
      if (isCurrent) row.classList.add('is-current');

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'cgbg-thumb-wrap';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = item.url;
      img.alt = fileLabel(item);
      thumbWrap.appendChild(img);

      const meta = document.createElement('div');
      meta.className = 'cgbg-gal-meta';

      const head = document.createElement('div');
      head.className = 'cgbg-gal-head';

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'cgbg-name-input';
      nameInput.placeholder = '이미지 이름 (예: 미소_카페)';
      nameInput.value = explicitName(item) || fileLabel(item);
      nameInput.title = isCurrent ? `${nameInput.value} (현재 배경)` : nameInput.value;

      const actions = document.createElement('div');
      actions.className = 'cgbg-gal-actions';

      const ta = document.createElement('textarea');
      ta.className = 'cgbg-textarea';
      ta.rows = 2;
      ta.placeholder = '상황 키워드 (예: 미소_카페, 흰 셔츠, 햇살 드는 창가, 다정하고 평온한 분위기)';
      ta.value = effectiveDescription(item);

      const aiOneBtn = document.createElement('button');
      aiOneBtn.type = 'button';
      aiOneBtn.className = 'cgbg-btn cgbg-btn-sm';
      aiOneBtn.textContent = 'AI 분석';
      aiOneBtn.disabled = batchJob.running || busyMatching;
      aiOneBtn.onclick = async () => {
        aiOneBtn.disabled = true;
        aiOneBtn.textContent = '분석 중...';
        try {
          const trimmedTitle = nameInput.value.trim();
          if (trimmedTitle && !NANOID_LIKE_RE.test(trimmedTitle)) {
            state.nameOverrides[item.id] = trimmedTitle;
          }
          const kw = await analyzeSingleGalleryImage(selectedCharId, charName, item);
          ta.value = kw;
          setStatus(`키워드 저장됨: ${fileLabel(item)}`);
        } catch (err) {
          setStatus(`분석 실패 (${fileLabel(item)}): ${err.message || err}`);
        } finally {
          aiOneBtn.disabled = false;
          aiOneBtn.textContent = 'AI 분석';
        }
      };

      const saveOneBtn = document.createElement('button');
      saveOneBtn.type = 'button';
      saveOneBtn.className = 'cgbg-btn cgbg-btn-sm';
      saveOneBtn.textContent = '저장';
      saveOneBtn.onclick = async () => {
        const newName = nameInput.value.trim();
        if (newName) state.nameOverrides[item.id] = newName;
        else delete state.nameOverrides[item.id];
        await saveGalleryItemDescription(selectedCharId, item.id, ta.value);
        saveState(true);
        setStatus(`이름·키워드 저장됨: ${fileLabel(item)}`);
      };

      if (activeChatId && activeChatData?.characterIds?.includes(selectedCharId)) {
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'cgbg-btn cgbg-btn-sm';
        applyBtn.textContent = '이 방 배경 적용';
        applyBtn.onclick = () => {
          setChatEnabled(activeChatId, true);
          saveState(true);
          crossfadeToUrl(item.url, { chatId: activeChatId });
          updateLauncherIndicators();
          setStatus(`이 채팅방 배경 적용됨: ${fileLabel(item)}`);
        };
        actions.appendChild(applyBtn);
      }

      const exclBtn = document.createElement('button');
      exclBtn.type = 'button';
      exclBtn.className = 'cgbg-btn cgbg-btn-sm';
      exclBtn.textContent = excluded ? '후보 포함' : '후보 제외';
      exclBtn.onclick = () => {
        if (state.excludedImages[item.id]) delete state.excludedImages[item.id];
        else state.excludedImages[item.id] = true;
        saveState(true);
        renderFilteredItems();
      };

      actions.append(aiOneBtn, saveOneBtn, exclBtn);
      head.append(nameInput, actions);
      meta.append(head, ta);
      row.append(thumbWrap, meta);
      listWrap.appendChild(row);
    }
  };

  searchInp.oninput = () => {
    gallerySearchQuery = searchInp.value;
    renderFilteredItems();
  };
  emptyFilterChk.onchange = () => {
    galleryOnlyEmptyFilter = emptyFilterChk.checked;
    renderFilteredItems();
  };

  renderFilteredItems();
}

// ---------- 초기화 및 정리 ----------

await loadState();
const removeNetworkObservers = installNetworkObservers();

const onKeyDown = e => {
  if (e.key === 'Escape' && modalEl) {
    e.stopPropagation();
    closeModal();
  }
};
window.addEventListener('keydown', onKeyDown, true);

const onResize = () => {
  if (fabBtn) applyFabPosition(fabBtn);
};
window.addEventListener('resize', onResize);

const onPopState = () => {
  syncCurrentChatRoute();
  ensureLaunchers();
};
window.addEventListener('popstate', onPopState);

const timerFn = M?.setInterval ? M.setInterval.bind(M) : window.setInterval.bind(window);
const clearTimerFn = M?.clearInterval ? M.clearInterval.bind(M) : window.clearInterval.bind(window);

const routePollId = timerFn(() => {
  if (!alive) return;
  ensureLaunchers();
  const cid = getChatIdFromUrl();
  if (cid !== activeChatId || (cid && isEnabledForChat(cid) && (!stageEl || !stageEl.isConnected))) {
    syncCurrentChatRoute();
  }
}, 900);

await syncCurrentChatRoute();
ensureLaunchers();
logInfo('v1.0.4 초기화 완료');

const cleanup = () => {
  alive = false;
  batchJob.abort = true;
  if (saveTimer) clearTimeout(saveTimer);
  clearTimerFn(routePollId);
  window.removeEventListener('keydown', onKeyDown, true);
  window.removeEventListener('resize', onResize);
  window.removeEventListener('popstate', onPopState);
  removeNetworkObservers();
  closeModal();
  if (fabBtn?.parentNode) fabBtn.parentNode.removeChild(fabBtn);
  unmountStage();
};

if (M?.onCleanup) M.onCleanup(cleanup);
return cleanup;
