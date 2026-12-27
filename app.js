import { SCAN_TOKEN, MY_NAME } from './config.php';

const MSG_CHUNK_SIZE = 50;
const MEDIA_CHUNK_SIZES = {
    images: 30,
    videos: 12,
    audio: 20,
    docs: 30
};
const MAX_DOM_MSGS = 200;
const MAX_CHAT_CACHE = 20;
const MAX_MEDIA_CACHE = 40;
const VOICE_SPEEDS = [1, 1.5, 2];
const JUMP_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="7" y1="17" x2="17" y2="7"></line><polyline points="7 7 17 7 17 17"></polyline></svg>`;

let currentChatID = null;
let currentFolders = [];
let currentTab = 'images';
let globalValidGroups = {};
let globalFolderStats = {};
let globalSidebarEntries = [];
let sidebarIndex = [];
let lastRenderedSourceFolder = null;

// In-memory LRU caches
const chatLatestCache = new Map();
const mediaCache = new Map();

// Active request abort controllers
let chatAbortController = null;
let searchAbortController = null;
let mediaAbortController = null;

// Lazy video metadata observer & preview state
let videoObserver = null;
let activePreviewTimeout = null;
let activePreviewVideo = null;

// Single shared Audio instance for all voice messages
const voiceAudio = new Audio();
voiceAudio.preload = 'none';
let voiceSpeed = 1;
let voiceState = {
    key: null,
    src: null,
    el: null,
    isSeeking: false
};
const audioDurationCache = new Map();

function getKnownDuration(src, fallback = null) {
    if (src && audioDurationCache.has(src)) {
        return audioDurationCache.get(src);
    }
    if (Number.isFinite(fallback) && fallback > 0) {
        if (src) audioDurationCache.set(src, fallback);
        return fallback;
    }
    return NaN;
}

function cacheActiveVoiceDuration() {
    if (voiceState.src && Number.isFinite(voiceAudio.duration) && voiceAudio.duration > 0) {
        audioDurationCache.set(voiceState.src, voiceAudio.duration);
    }
}

// Lightbox gallery state
let lightboxState = {
    items: [],
    index: 0,
    touchStartX: 0,
    touchStartY: 0
};

// Scroll rAF guards
let msgScrollTicking = false;
let mediaScrollTicking = false;

let renderState = {
    firstCursor: null,
    lastCursor: null,
    hasMoreBefore: false,
    hasMoreAfter: false,
    isLoadingMsgs: false,
    mediaOffset: 0,
    mediaHasMore: false,
    mediaLoading: false,
    drawerDirty: false,
    isSearching: false,
    isHistoryView: false,
    activeLoadSeq: 0,
    activeMediaSeq: 0
};

const getSafeId = (str) => {
    const bytes = new TextEncoder().encode(str);
    const binString = Array.from(bytes, (byte) => String.fromCodePoint(byte)).join('');
    return btoa(binString).replace(/[^a-zA-Z0-9]/g, '');
};

const getChatKey = (folders) => folders.join('\0');

function lruGet(map, key) {
    if (!map.has(key)) return undefined;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
}

function lruSet(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > maxSize) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
}

function isDrawerVisible() {
    const app = document.querySelector('.app-container');
    const drawer = document.getElementById('mediaDrawer');
    if (!drawer) return false;
    if (window.innerWidth > 768) {
        return !(app && app.classList.contains('drawer-collapsed'));
    }
    return drawer.classList.contains('active');
}

function abortController(ctrl) {
    if (ctrl) {
        try { ctrl.abort(); } catch (_) {}
    }
    return null;
}

function formatAudioTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
    const total = Math.floor(seconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatDateDDMMYYYY(dateStr) {
    if (!dateStr) return '';
    const parts = dateStr.split('/');
    if (parts.length !== 3) return dateStr;
    const dd = parts[0].padStart(2, '0');
    const mm = parts[1].padStart(2, '0');
    let yyyy = parts[2];
    if (yyyy.length === 2) yyyy = String(2000 + parseInt(yyyy, 10));
    return `${dd}/${mm}/${yyyy}`;
}

function formatFileSize(bytes) {
    if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
    const gb = mb / 1024;
    return `${gb.toFixed(2)} GB`;
}

function safeDecodeFilename(str) {
    try {
        return decodeURIComponent(str);
    } catch (_) {
        return str;
    }
}

async function apiFetch(action, params = {}, signal = undefined) {
    const url = new URLSearchParams();
    url.set('action', action);

    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
            value.forEach(v => url.append(`${key}[]`, v));
        } else {
            url.set(key, String(value));
        }
    }

    const res = await fetch(`api.php?${url.toString()}`, {
        headers: {
            'X-Chronicle-Token': SCAN_TOKEN
        },
        signal
    });

    if (!res.ok) {
        throw new Error(`API error (${res.status}) on ${action}`);
    }
    return res.json();
}

// --- VOICE MESSAGE CONTROLLER ---
function resetVoiceUI(el) {
    if (!el) return;
    const playBtn = el.querySelector('.voice-play-btn');
    const seek = el.querySelector('.voice-seek');
    const timeEl = el.querySelector('.voice-time');
    const knownDur = getKnownDuration(el.dataset.voiceSrc);
    if (playBtn) playBtn.textContent = '▶';
    if (seek) seek.value = '0';
    if (timeEl) timeEl.textContent = `0:00 / ${formatAudioTime(knownDur)}`;
}

function updateVoiceUI(el) {
    if (!el || !el.isConnected) return;
    const playBtn = el.querySelector('.voice-play-btn');
    const seek = el.querySelector('.voice-seek');
    const timeEl = el.querySelector('.voice-time');
    const speedBtn = el.querySelector('.voice-speed-btn');

    if (playBtn) playBtn.textContent = voiceAudio.paused ? '▶' : '❚❚';
    if (speedBtn) speedBtn.textContent = `${voiceSpeed}x`;

    const cur = voiceAudio.currentTime || 0;
    const liveDur = voiceAudio.duration;
    const dur = (Number.isFinite(liveDur) && liveDur > 0)
        ? liveDur
        : getKnownDuration(voiceState.src);

    if (timeEl) {
        timeEl.textContent = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
    }
    if (seek && !voiceState.isSeeking) {
        seek.value = (Number.isFinite(dur) && dur > 0) ? String(Math.round((cur / dur) * 1000)) : '0';
    }
}

function setupVoiceAudioEvents() {
    voiceAudio.addEventListener('play', () => updateVoiceUI(voiceState.el));
    voiceAudio.addEventListener('pause', () => updateVoiceUI(voiceState.el));
    voiceAudio.addEventListener('loadedmetadata', () => {
        cacheActiveVoiceDuration();
        updateVoiceUI(voiceState.el);
    });
    voiceAudio.addEventListener('durationchange', () => {
        cacheActiveVoiceDuration();
        updateVoiceUI(voiceState.el);
    });
    voiceAudio.addEventListener('timeupdate', () => updateVoiceUI(voiceState.el));
    voiceAudio.addEventListener('ended', () => {
        voiceAudio.currentTime = 0;
        updateVoiceUI(voiceState.el);
    });
}

function skipVoice(playerEl, deltaSec) {
    const key = playerEl.dataset.voiceKey;
    if (voiceState.key !== key) {
        toggleVoicePlayback(playerEl);
        return;
    }
    const dur = (Number.isFinite(voiceAudio.duration) && voiceAudio.duration > 0)
        ? voiceAudio.duration
        : getKnownDuration(voiceState.src);
    if (!Number.isFinite(dur) || dur <= 0) return;
    const next = Math.max(0, Math.min(dur, voiceAudio.currentTime + deltaSec));
    voiceAudio.currentTime = next;
    updateVoiceUI(playerEl);
}

function resetVoicePlayer() {
    voiceAudio.pause();
    voiceAudio.removeAttribute('src');
    voiceAudio.load();
    resetVoiceUI(voiceState.el);
    voiceState.key = null;
    voiceState.src = null;
    voiceState.el = null;
    voiceState.isSeeking = false;
}

function toggleVoicePlayback(playerEl) {
    const key = playerEl.dataset.voiceKey;
    const src = playerEl.dataset.voiceSrc;
    if (!key || !src) return;

    stopActivePreview();

    if (voiceState.key === key) {
        voiceState.el = playerEl;
        if (voiceAudio.paused) {
            voiceAudio.playbackRate = voiceSpeed;
            voiceAudio.play().catch(err => console.warn('Audio play failed:', err));
        } else {
            voiceAudio.pause();
        }
        updateVoiceUI(playerEl);
        return;
    }

    // Switching to a different voice note
    if (voiceState.el && voiceState.el !== playerEl) {
        resetVoiceUI(voiceState.el);
    }

    voiceState.key = key;
    voiceState.src = src;
    voiceState.el = playerEl;
    voiceState.isSeeking = false;

    voiceAudio.src = src;
    voiceAudio.playbackRate = voiceSpeed;
    voiceAudio.play().catch(err => console.warn('Audio play failed:', err));
    updateVoiceUI(playerEl);
}

function cycleVoiceSpeed(playerEl) {
    const idx = VOICE_SPEEDS.indexOf(voiceSpeed);
    voiceSpeed = VOICE_SPEEDS[(idx + 1) % VOICE_SPEEDS.length];
    document.querySelectorAll('.voice-speed-btn').forEach(btn => {
        btn.textContent = `${voiceSpeed}x`;
    });
    if (voiceState.key) {
        voiceAudio.playbackRate = voiceSpeed;
    }
}

function buildVoicePlayerHTML(voiceKey, path, filename, drawerMeta = null, initialDuration = null) {
    const safeKey = escapeHTML(voiceKey);
    const safePath = escapeHTML(path);
    const isDrawer = Boolean(drawerMeta);
    const knownDur = getKnownDuration(path, initialDuration);

    let headerHtml = '';
    if (isDrawer) {
        const sender = drawerMeta.sender || 'Unknown';
        const isMe = sender.includes(MY_NAME);
        const senderColor = isMe ? 'var(--accent-color)' : stringToColor(sender);
        const dateFormatted = formatDateDDMMYYYY(drawerMeta.date || '');
        headerHtml = `
            <div class="voice-drawer-top">
                <span class="voice-sender" style="color:${senderColor}">${escapeHTML(sender)}</span>
                <div class="voice-drawer-right">
                    <span class="voice-date">${escapeHTML(dateFormatted)}</span>
                    ${drawerMeta.msgId ? `<button type="button" class="jump-msg-btn compact" data-jump-id="${drawerMeta.msgId}" title="Go to message" aria-label="Go to message">${JUMP_ICON_SVG}</button>` : ''}
                </div>
            </div>`;
    }

    const isActive = voiceState.key === voiceKey;
    const playIcon = (isActive && !voiceAudio.paused) ? '❚❚' : '▶';

    return `
        <div class="voice-player ${isDrawer ? 'voice-player-drawer' : ''}"
             data-voice-key="${safeKey}"
             data-voice-src="${safePath}">
            ${headerHtml}
            <div class="voice-player-main">
                <button type="button" class="voice-play-btn" data-voice-action="toggle" aria-label="Play or pause">${playIcon}</button>
                <div class="voice-seek-wrap">
                    <input type="range" class="voice-seek" min="0" max="1000" value="0" aria-label="Seek voice message">
                    <div class="voice-controls-row">
                        <span class="voice-time">0:00 / ${formatAudioTime(knownDur)}</span>
                        <div class="voice-btn-group">
                            <button type="button" class="voice-mini-btn" data-voice-action="skip" data-skip="-5" title="Back 5 seconds">-5s</button>
                            <button type="button" class="voice-mini-btn" data-voice-action="skip" data-skip="5" title="Forward 5 seconds">+5s</button>
                            <button type="button" class="voice-mini-btn speed voice-speed-btn" data-voice-action="speed" title="Playback speed">${voiceSpeed}x</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
}

// --- IMAGE LIGHTBOX ---
function renderLightboxSlide() {
    const modal = document.getElementById('lightbox');
    const imgEl = document.getElementById('lightboxImg');
    const titleEl = document.getElementById('lightboxTitle');
    const counterEl = document.getElementById('lightboxCounter');
    const jumpEl = document.getElementById('lightboxJump');
    const openEl = document.getElementById('lightboxOpen');
    const downloadEl = document.getElementById('lightboxDownload');
    const prevBtn = document.getElementById('lightboxPrev');
    const nextBtn = document.getElementById('lightboxNext');

    if (!modal || !imgEl || !lightboxState.items.length) return;

    const total = lightboxState.items.length;
    const item = lightboxState.items[lightboxState.index];
    const displayName = item.filename || safeDecodeFilename(item.src.split('/').pop() || 'image');

    imgEl.src = item.src;
    imgEl.alt = displayName;
    if (titleEl) titleEl.textContent = displayName;
    if (counterEl) counterEl.textContent = total > 1 ? `${lightboxState.index + 1} / ${total}` : '';
    if (jumpEl) jumpEl.classList.toggle('hidden', !(item.showJump && item.msgId));
    if (openEl) openEl.href = item.src;
    if (downloadEl) {
        downloadEl.href = item.src;
        downloadEl.download = displayName;
    }

    if (prevBtn) prevBtn.classList.toggle('hidden', total <= 1);
    if (nextBtn) nextBtn.classList.toggle('hidden', total <= 1);
}

function openLightbox(items, startIndex = 0) {
    const modal = document.getElementById('lightbox');
    if (!modal || !items.length) return;

    lightboxState.items = items;
    lightboxState.index = Math.max(0, Math.min(items.length - 1, startIndex));
    renderLightboxSlide();
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
}

function closeLightbox() {
    const modal = document.getElementById('lightbox');
    const imgEl = document.getElementById('lightboxImg');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    if (imgEl) imgEl.src = '';
    lightboxState.items = [];
    lightboxState.index = 0;
}

function jumpFromDrawer(msgId) {
    if (!msgId) return;
    closeLightbox();
    if (window.innerWidth <= 768) {
        const drawer = document.getElementById('mediaDrawer');
        if (drawer) drawer.classList.remove('active');
    }
    window.jumpToMessage(msgId);
}

function stepLightbox(delta) {
    const len = lightboxState.items.length;
    if (len <= 1) return;
    lightboxState.index = (lightboxState.index + delta + len) % len;
    renderLightboxSlide();
}

function setupLightbox() {
    const modal = document.getElementById('lightbox');
    if (!modal) return;

    document.getElementById('lightboxClose')?.addEventListener('click', closeLightbox);
	document.getElementById('lightboxJump')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = lightboxState.items[lightboxState.index];
        if (item && item.msgId) {
            jumpFromDrawer(item.msgId);
        }
    });
    document.getElementById('lightboxPrev')?.addEventListener('click', (e) => {
        e.stopPropagation();
        stepLightbox(-1);
    });
    document.getElementById('lightboxNext')?.addEventListener('click', (e) => {
        e.stopPropagation();
        stepLightbox(1);
    });

    // Click backdrop outside image to close
    modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.classList.contains('lightbox-stage')) {
            closeLightbox();
        }
    });

    // Keyboard controls
    document.addEventListener('keydown', (e) => {
        if (!modal.classList.contains('open')) return;
        if (e.key === 'Escape') closeLightbox();
        else if (e.key === 'ArrowLeft') stepLightbox(-1);
        else if (e.key === 'ArrowRight') stepLightbox(1);
    });

    // Basic touch swipe for mobile
    modal.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        lightboxState.touchStartX = e.touches[0].clientX;
        lightboxState.touchStartY = e.touches[0].clientY;
    }, { passive: true });

    modal.addEventListener('touchend', (e) => {
        if (e.changedTouches.length !== 1) return;
        const dx = e.changedTouches[0].clientX - lightboxState.touchStartX;
        const dy = e.changedTouches[0].clientY - lightboxState.touchStartY;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
            stepLightbox(dx < 0 ? 1 : -1);
        }
    }, { passive: true });
}

// --- MOBILE NAVIGATION HELPERS ---
window.closeMobileChat = () => {
    const chatArea = document.getElementById('chatArea');
    if (chatArea) chatArea.classList.remove('active');
    const drawer = document.getElementById('mediaDrawer');
    if (drawer) drawer.classList.remove('active');
    const searchBox = document.getElementById('msgSearch');
    if (searchBox) searchBox.value = '';
    searchAbortController = abortController(searchAbortController);
    renderState.isSearching = false;
};

window.toggleSidebar = () => {
    const app = document.querySelector('.app-container');
    if (!app || window.innerWidth <= 768) return;
    const isCollapsed = app.classList.toggle('sidebar-collapsed');
    localStorage.setItem('chronicle_sidebar_collapsed', isCollapsed ? 'true' : 'false');
};

window.toggleDrawer = () => {
    const app = document.querySelector('.app-container');
    const drawer = document.getElementById('mediaDrawer');
    if (!drawer) return;

    if (window.innerWidth > 768 && app) {
        const isCollapsed = app.classList.toggle('drawer-collapsed');
        localStorage.setItem('chronicle_drawer_collapsed', isCollapsed ? 'true' : 'false');
        if (!isCollapsed && currentChatID && renderState.drawerDirty) {
            renderMediaDrawer(true);
        }
        return;
    }

    const isOpening = !drawer.classList.contains('active');
    drawer.classList.toggle('active');
    if (isOpening && currentChatID && renderState.drawerDirty) {
        renderMediaDrawer(true);
    }
};

function initVideoObserver() {
    const root = document.getElementById('drawerContent');
    if (!root || !('IntersectionObserver' in window)) return;

    videoObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            const video = entry.target;
            if (!video.src && video.dataset.src) {
                video.preload = 'metadata';
                video.src = video.dataset.src;
            }
            videoObserver.unobserve(video);
        });
    }, {
        root,
        rootMargin: '150px 0px'
    });
}

function observeLazyVideos(container) {
    if (!container) return;
    const videos = container.querySelectorAll('video[data-src]:not([poster])');
    if (!videoObserver) {
        videos.forEach(v => {
            if (!v.src && v.dataset.src) {
                v.preload = 'metadata';
                v.src = v.dataset.src;
            }
        });
        return;
    }
    videos.forEach(v => {
        if (!v.src) videoObserver.observe(v);
    });
}

function handleVoiceDelegatedEvents(container) {
    container.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('[data-voice-action]');
        if (!actionBtn) return;
        const player = actionBtn.closest('.voice-player');
        if (!player) return;

        e.stopPropagation();
        const action = actionBtn.dataset.voiceAction;
        if (action === 'toggle') {
            toggleVoicePlayback(player);
        } else if (action === 'skip') {
            skipVoice(player, Number(actionBtn.dataset.skip) || 0);
        } else if (action === 'speed') {
            cycleVoiceSpeed(player);
        }
    });

    container.addEventListener('input', (e) => {
        if (!e.target.matches('.voice-seek')) return;
        const player = e.target.closest('.voice-player');
        if (!player) return;

        if (voiceState.key !== player.dataset.voiceKey) return;
        voiceState.isSeeking = true;
        const dur = voiceAudio.duration;
        if (Number.isFinite(dur) && dur > 0) {
            const target = (Number(e.target.value) / 1000) * dur;
            const timeEl = player.querySelector('.voice-time');
            if (timeEl) timeEl.textContent = `${formatAudioTime(target)} / ${formatAudioTime(dur)}`;
        }
    });

    container.addEventListener('change', (e) => {
        if (!e.target.matches('.voice-seek')) return;
        const player = e.target.closest('.voice-player');
        if (!player) return;

        if (voiceState.key !== player.dataset.voiceKey) {
            e.target.value = '0';
            return;
        }
        const dur = voiceAudio.duration;
        if (Number.isFinite(dur) && dur > 0) {
            voiceAudio.currentTime = (Number(e.target.value) / 1000) * dur;
        }
        voiceState.isSeeking = false;
        updateVoiceUI(player);
    });
}

function setupEventDelegation() {
    const msgContainer = document.getElementById('messageContainer');
    if (msgContainer) {
        handleVoiceDelegatedEvents(msgContainer);

        msgContainer.addEventListener('click', (e) => {
            const img = e.target.closest('.media-container img');
            if (img && img.src) {
                e.stopPropagation();
                const allImgs = Array.from(msgContainer.querySelectorAll('.media-container img'));
                const items = allImgs.map(el => ({
                src: el.dataset.fullSrc || el.src,
                    filename: el.dataset.filename || '',
                    msgId: el.dataset.msgId ? Number(el.dataset.msgId) : null,
                    showJump: Boolean(el.closest('.search-result-item'))
                }));
                openLightbox(items, Math.max(0, allImgs.indexOf(img)));
                return;
            }

            if (e.target.closest('.voice-player, video, a.wa-link, a.doc-card')) {
                return;
            }

            const searchItem = e.target.closest('.search-result-item');
            if (searchItem && searchItem.dataset.id) {
                window.jumpToMessage(Number(searchItem.dataset.id));
            }
        });
    }

    const drawerContent = document.getElementById('drawerContent');
    if (drawerContent) {
        handleVoiceDelegatedEvents(drawerContent);

        drawerContent.addEventListener('click', (e) => {
            const jumpBtn = e.target.closest('[data-jump-id]');
            if (jumpBtn) {
                e.preventDefault();
                e.stopPropagation();
                jumpFromDrawer(Number(jumpBtn.dataset.jumpId));
                return;
            }

            const menuItem = e.target.closest('.ctx-menu-item');
            if (menuItem) {
                e.stopPropagation();
                const action = menuItem.dataset.action;
                const path = menuItem.dataset.path;
                const filename = menuItem.dataset.filename || '';
                const msgId = Number(menuItem.dataset.msgId || 0);
                const menu = menuItem.closest('.ctx-menu');
                if (menu) menu.style.display = 'none';

                if (action === 'jump' && msgId) {
                    jumpFromDrawer(msgId);
                } else if (action === 'open' && path) {
                    window.openVideo(path);
                } else if (action === 'download' && path) {
                    window.downloadFile(path, filename);
                }
                return;
            }

            const menuBtn = e.target.closest('.video-menu-btn');
            if (menuBtn) {
                const vidItem = menuBtn.closest('.video-item');
                if (vidItem && vidItem.dataset.vidId) {
                    window.toggleMenu(e, vidItem.dataset.vidId, menuBtn);
                }
                return;
            }

            const playBtn = e.target.closest('.mini-play-btn');
            if (playBtn) {
                const vidItem = playBtn.closest('.video-item');
                if (vidItem && vidItem.dataset.vidId) {
                    window.playPreview(vidItem.dataset.vidId);
                }
                return;
            }

            const img = e.target.closest('.grid-item img');
            if (img && img.src) {
                const allImgs = Array.from(drawerContent.querySelectorAll('.grid-item img'));
                const items = allImgs.map(el => ({
                src: el.dataset.fullSrc || el.src,
                    filename: el.dataset.filename || '',
                    msgId: el.dataset.msgId ? Number(el.dataset.msgId) : null,
                    showJump: true
                }));
                openLightbox(items, Math.max(0, allImgs.indexOf(img)));
            }
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    setupVoiceAudioEvents();
    setupLightbox();
    initVideoObserver();
    setupEventDelegation();

	const appContainer = document.querySelector('.app-container');
    if (appContainer) {
        if (localStorage.getItem('chronicle_sidebar_collapsed') === 'true') {
            appContainer.classList.add('sidebar-collapsed');
        }
        if (localStorage.getItem('chronicle_drawer_collapsed') === 'true') {
            appContainer.classList.add('drawer-collapsed');
        }
    }

    initApp();

    const contactSearch = document.getElementById('contactSearch');
    if (contactSearch) {
        contactSearch.value = '';
        contactSearch.addEventListener('input', (e) => filterContacts(e.target.value));
    }

    let timeout = null;
    const msgSearch = document.getElementById('msgSearch');
    if (msgSearch) {
        msgSearch.addEventListener('input', (e) => {
            clearTimeout(timeout);
            const val = e.target.value.trim();
            if (val.length === 1) return; // Wait for 2+ chars (or Enter)
            timeout = setTimeout(() => handleSearch(val), 350);
        });
        msgSearch.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                clearTimeout(timeout);
                handleSearch(e.target.value.trim());
            }
        });
    }

    document.getElementById('messageContainer').addEventListener('scroll', () => {
        if (msgScrollTicking) return;
        msgScrollTicking = true;
        requestAnimationFrame(() => {
            msgScrollTicking = false;
            handleMessageScroll();
        });
    }, { passive: true });

    document.getElementById('drawerContent').addEventListener('scroll', () => {
        if (mediaScrollTicking) return;
        mediaScrollTicking = true;
        requestAnimationFrame(() => {
            mediaScrollTicking = false;
            handleMediaScroll();
        });
    }, { passive: true });

    window.addEventListener('resize', () => {
        if (window.innerWidth > 768 && currentChatID && renderState.drawerDirty) {
            renderMediaDrawer(true);
        }
    });
});

async function initApp() {
    try {
        const chats = await apiFetch('list');
        globalFolderStats = {};
        globalValidGroups = {};

        chats.forEach(c => {
            globalFolderStats[c.id] = {
                id: c.id,
                timestamp: c.timestamp || 0,
                lastMsg: c.lastMsg || '',
                lastDate: c.lastDate || '',
                msgCount: c.msgCount || 0
            };
        });

        const baseMap = {};
        chats.forEach(chatObj => {
            let baseName = chatObj.id;
            let suffix = null;
            const underscoreMatch = chatObj.id.match(/^(.+?)_(\d{2})$/);
            const parenMatch = chatObj.id.match(/^(.+?)\((\d+)\)$/);
            if (underscoreMatch) {
                baseName = underscoreMatch[1];
                suffix = parseInt(underscoreMatch[2], 10);
            } else if (parenMatch) {
                baseName = parenMatch[1];
                suffix = parseInt(parenMatch[2], 10);
            }
            if (!baseMap[baseName]) baseMap[baseName] = [];
            baseMap[baseName].push({ suffix, chatObj });
        });

        const standalones = [];

        for (const baseName in baseMap) {
            const items = baseMap[baseName];
            const numbered = items.filter(i => i.suffix !== null).sort((a, b) => a.suffix - b.suffix);
            const baseEntry = items.find(i => i.suffix === null);

            if (numbered.length < 2) {
                items.forEach(item => standalones.push(item.chatObj));
                continue;
            }

            let isGapless = true;
            for (let i = 1; i < numbered.length; i++) {
                if (numbered[i].suffix !== numbered[i - 1].suffix + 1) {
                    isGapless = false;
                    break;
                }
            }

            if (!isGapless) {
                items.forEach(item => standalones.push(item.chatObj));
                continue;
            }

            const orderedGroup = baseEntry ? [baseEntry, ...numbered] : numbered;
            globalValidGroups[baseName] = orderedGroup.map(item => item.chatObj);
        }

        globalSidebarEntries = [];

        standalones.forEach(chatObj => {
            const stats = globalFolderStats[chatObj.id] || { timestamp: 0, lastMsg: '', lastDate: '' };
            globalSidebarEntries.push({
                type: 'standalone',
                id: chatObj.id,
                timestamp: stats.timestamp,
                lastMsg: stats.lastMsg
            });
        });

        for (const baseName in globalValidGroups) {
            const groupFoldersList = globalValidGroups[baseName];
            let maxTime = 0;
            let latestMsg = '';
            groupFoldersList.forEach(chatObj => {
                const stats = globalFolderStats[chatObj.id];
                if (stats && stats.timestamp > maxTime) {
                    maxTime = stats.timestamp;
                    latestMsg = stats.lastMsg;
                }
            });
            globalSidebarEntries.push({
                type: 'group',
                id: baseName,
                folders: groupFoldersList,
                timestamp: maxTime,
                lastMsg: latestMsg
            });
        }

        globalSidebarEntries.sort((a, b) => b.timestamp - a.timestamp);
        renderSidebar(globalSidebarEntries);
    } catch (err) {
        console.error('Initialization error:', err);
        const listContainer = document.getElementById('chatList');
        if (listContainer) {
            listContainer.innerHTML = '<div style="padding:40px; text-align:center; color:var(--text-secondary);">Failed to load chats.</div>';
        }
    }
}

function stopActivePreview() {
    if (activePreviewTimeout) {
        clearTimeout(activePreviewTimeout);
        activePreviewTimeout = null;
    }
    if (activePreviewVideo) {
        activePreviewVideo.pause();
        activePreviewVideo.currentTime = 0;
        if (activePreviewVideo.nextElementSibling) {
            activePreviewVideo.nextElementSibling.style.display = 'flex';
        }
        activePreviewVideo = null;
    }
}

function applyLatestChatData(container, data) {
    renderState.firstCursor = data.first_cursor;
    renderState.lastCursor = data.last_cursor;
    renderState.hasMoreBefore = data.has_more_before;
    renderState.hasMoreAfter = data.has_more_after;
    lastRenderedSourceFolder = null;

    container.innerHTML = '';
    renderMessageChunk(data.messages, 'bottom');
    container.scrollTop = container.scrollHeight;
}

async function openChatSession(displayID, folders) {
    currentChatID = displayID;
    currentFolders = folders;
    const chatKey = getChatKey(folders);
    const loadSeq = ++renderState.activeLoadSeq;

    chatAbortController = abortController(chatAbortController);
    searchAbortController = abortController(searchAbortController);
    mediaAbortController = abortController(mediaAbortController);
    stopActivePreview();
    resetVoicePlayer();
    closeLightbox();

    const chatArea = document.getElementById('chatArea');
    if (chatArea) chatArea.classList.add('active');
    const drawer = document.getElementById('mediaDrawer');
    if (drawer) drawer.classList.remove('active');

    renderState.isSearching = false;
    renderState.isHistoryView = false;
    renderState.firstCursor = null;
    renderState.lastCursor = null;
    renderState.hasMoreBefore = false;
    renderState.hasMoreAfter = false;
    renderState.isLoadingMsgs = true;
    renderState.mediaOffset = 0;
    renderState.mediaHasMore = false;
    renderState.mediaLoading = false;
    renderState.drawerDirty = true;
    lastRenderedSourceFolder = null;

    document.querySelectorAll('.chat-item.active').forEach(el => el.classList.remove('active'));
    const activeItem = document.getElementById(`chat-item-${getSafeId(displayID)}`);
    if (activeItem) {
        activeItem.classList.add('active');
        activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    document.getElementById('chatTitle').innerText = displayID;
    document.getElementById('jumpToPresentBtn').style.display = 'none';

    const searchBox = document.getElementById('msgSearch');
    searchBox.style.display = 'block';
    searchBox.value = '';

    currentTab = 'images';
    const tabs = document.querySelectorAll('.tab');
    tabs.forEach(t => t.classList.remove('active'));
    if (tabs.length > 0) tabs[0].classList.add('active');

    if (videoObserver) videoObserver.disconnect();
    const drawerContent = document.getElementById('drawerContent');
    if (drawerContent) drawerContent.innerHTML = '';

    const container = document.getElementById('messageContainer');
    const cached = lruGet(chatLatestCache, chatKey);

    if (cached) {
        applyLatestChatData(container, cached);
        renderState.isLoadingMsgs = false;
        if (isDrawerVisible()) {
            renderMediaDrawer(true);
        }
        return;
    }

    container.innerHTML = '<div class="loading-indicator">Loading chat...</div>';
    chatAbortController = new AbortController();

    try {
        const data = await apiFetch('messages', {
            folders: currentFolders,
            dir: 'latest',
            limit: MSG_CHUNK_SIZE
        }, chatAbortController.signal);

        if (loadSeq !== renderState.activeLoadSeq) return;

        lruSet(chatLatestCache, chatKey, data, MAX_CHAT_CACHE);
        applyLatestChatData(container, data);

        if (isDrawerVisible()) {
            renderMediaDrawer(true);
        }
    } catch (err) {
        if (err.name === 'AbortError' || loadSeq !== renderState.activeLoadSeq) return;
        console.error('Failed to load chat:', err);
        container.innerHTML = '<div class="loading-indicator">Failed to load chat.</div>';
    } finally {
        if (loadSeq === renderState.activeLoadSeq) {
            renderState.isLoadingMsgs = false;
        }
    }
}

async function loadChat(folderID) {
    return openChatSession(folderID, [folderID]);
}

async function loadMergedChat(baseName) {
    const foldersList = globalValidGroups[baseName];
    if (!foldersList) return;
    return openChatSession(baseName, foldersList.map(f => f.id));
}

window.jumpToLatest = () => {
    if (!currentChatID) return;
    if (globalValidGroups[currentChatID]) {
        loadMergedChat(currentChatID);
    } else {
        loadChat(currentChatID);
    }
};

window.jumpToMessage = async (msgId) => {
    if (!currentChatID || !currentFolders.length) return;
    const loadSeq = ++renderState.activeLoadSeq;

    chatAbortController = abortController(chatAbortController);
    searchAbortController = abortController(searchAbortController);
    resetVoicePlayer();

    renderState.isSearching = false;
    renderState.isHistoryView = true;
    renderState.isLoadingMsgs = true;
    lastRenderedSourceFolder = null;

    document.getElementById('msgSearch').value = '';
    const container = document.getElementById('messageContainer');
    container.innerHTML = '<div class="loading-indicator">Jumping to message...</div>';

    chatAbortController = new AbortController();

    try {
        const data = await apiFetch('around', {
            folders: currentFolders,
            msg_id: msgId,
            limit: MSG_CHUNK_SIZE
        }, chatAbortController.signal);

        if (loadSeq !== renderState.activeLoadSeq) return;

        renderState.firstCursor = data.first_cursor;
        renderState.lastCursor = data.last_cursor;
        renderState.hasMoreBefore = data.has_more_before;
        renderState.hasMoreAfter = data.has_more_after;

        container.innerHTML = '';
        renderMessageChunk(data.messages, 'bottom');

        const targetEl = document.getElementById(`msg-${msgId}`);
        if (targetEl) {
            targetEl.scrollIntoView({ block: 'center', behavior: 'auto' });
            targetEl.classList.add('flash-highlight');
            setTimeout(() => targetEl.classList.remove('flash-highlight'), 2000);
        }

        updateJumpButton();
    } catch (err) {
        if (err.name === 'AbortError' || loadSeq !== renderState.activeLoadSeq) return;
        console.error('Failed to jump to message:', err);
        container.innerHTML = '<div class="loading-indicator">Failed to load message.</div>';
    } finally {
        if (loadSeq === renderState.activeLoadSeq) {
            renderState.isLoadingMsgs = false;
        }
    }
};

function updateJumpButton() {
    const container = document.getElementById('messageContainer');
    const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const isAtVisualBottom = distFromBottom < 300;

    if (!renderState.hasMoreAfter && isAtVisualBottom) {
        document.getElementById('jumpToPresentBtn').style.display = 'none';
    } else {
        document.getElementById('jumpToPresentBtn').style.display = 'flex';
    }
}

async function handleMessageScroll() {
    if (renderState.isSearching || renderState.isLoadingMsgs) return;
    if (!currentChatID || !currentFolders.length) return;

    const container = document.getElementById('messageContainer');
    const loadSeq = renderState.activeLoadSeq;

    if (container.scrollTop <= 300 && renderState.hasMoreBefore && renderState.firstCursor) {
        renderState.isLoadingMsgs = true;
        chatAbortController = abortController(chatAbortController);
        chatAbortController = new AbortController();

        try {
            const c = renderState.firstCursor;
            const data = await apiFetch('messages', {
                folders: currentFolders,
                dir: 'before',
                limit: MSG_CHUNK_SIZE,
                cursor_ts: c.ts,
                cursor_seq: c.seq,
                cursor_id: c.id
            }, chatAbortController.signal);
            if (loadSeq !== renderState.activeLoadSeq) return;

            if (data.messages.length > 0) {
                renderMessageChunk(data.messages, 'top');
                renderState.firstCursor = data.first_cursor;
            }
            renderState.hasMoreBefore = data.has_more_before;
            pruneDOM('bottom');
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.error('Failed loading older messages:', err);
            }
        } finally {
            if (loadSeq === renderState.activeLoadSeq) {
                renderState.isLoadingMsgs = false;
            }
        }
    } else if (
        container.scrollHeight - container.scrollTop <= container.clientHeight + 400 &&
        renderState.hasMoreAfter &&
        renderState.lastCursor
    ) {
        renderState.isLoadingMsgs = true;
        chatAbortController = abortController(chatAbortController);
        chatAbortController = new AbortController();

        try {
            const c = renderState.lastCursor;
            const data = await apiFetch('messages', {
                folders: currentFolders,
                dir: 'after',
                limit: MSG_CHUNK_SIZE,
                cursor_ts: c.ts,
                cursor_seq: c.seq,
                cursor_id: c.id
            }, chatAbortController.signal);
            if (loadSeq !== renderState.activeLoadSeq) return;

            if (data.messages.length > 0) {
                renderMessageChunk(data.messages, 'bottom');
                renderState.lastCursor = data.last_cursor;
            }
            renderState.hasMoreAfter = data.has_more_after;
            pruneDOM('top');
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.error('Failed loading newer messages:', err);
            }
        } finally {
            if (loadSeq === renderState.activeLoadSeq) {
                renderState.isLoadingMsgs = false;
            }
        }
    }

    updateJumpButton();
}

function getCursorFromEl(el) {
    if (!el || !el.dataset.id) return null;
    return {
        ts: parseInt(el.dataset.ts, 10),
        seq: parseInt(el.dataset.seq, 10),
        id: parseInt(el.dataset.id, 10)
    };
}

function getVisibleAnchor(container) {
    const cTop = container.getBoundingClientRect().top;
    const msgs = container.querySelectorAll('.msg');
    for (let i = 0; i < msgs.length; i++) {
        const rect = msgs[i].getBoundingClientRect();
        if (rect.bottom > cTop) {
            return { el: msgs[i], top: rect.top };
        }
    }
    return null;
}

function restoreAnchor(container, anchor) {
    if (!anchor || !anchor.el || !anchor.el.isConnected) return;
    const diff = anchor.el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(diff) > 0.5) {
        container.scrollTop += diff;
    }
}

function pruneDOM(direction) {
    const container = document.getElementById('messageContainer');
    const msgEls = container.querySelectorAll('.msg');
    if (msgEls.length <= MAX_DOM_MSGS) return;

    const toRemove = msgEls.length - MAX_DOM_MSGS;
    const children = Array.from(container.children);

    if (direction === 'top') {
        const anchor = getVisibleAnchor(container);
        let removedMsgs = 0;

        for (let i = 0; i < children.length && removedMsgs < toRemove; i++) {
            const el = children[i];
            if (el.classList.contains('msg')) removedMsgs++;
            el.remove();
        }

        // Exact subpixel restoration (accounts for margins, flex gap, dividers, and clamping)
        restoreAnchor(container, anchor);

        const firstMsg = container.querySelector('.msg');
        if (firstMsg) {
            renderState.firstCursor = getCursorFromEl(firstMsg);
            renderState.hasMoreBefore = true;
        }
    } else if (direction === 'bottom') {
        let removedMsgs = 0;
        for (let i = children.length - 1; i >= 0 && removedMsgs < toRemove; i--) {
            const el = children[i];
            if (el.classList.contains('msg')) removedMsgs++;
            el.remove();
        }

        const remainingMsgs = container.querySelectorAll('.msg');
        if (remainingMsgs.length > 0) {
            renderState.lastCursor = getCursorFromEl(remainingMsgs[remainingMsgs.length - 1]);
            renderState.hasMoreAfter = true;
        }
    }

    if (voiceState.el && !voiceState.el.isConnected) {
        resetVoicePlayer();
    }
}

function renderMessageChunk(chunk, position) {
    const container = document.getElementById('messageContainer');
    const anchor = position === 'top' ? getVisibleAnchor(container) : null;

    let html = '';
    let lastDate = '';

    chunk.forEach(msg => {
        if (msg.date !== lastDate) {
            html += `<div class="date-divider" data-date="${escapeHTML(msg.date)}">${escapeHTML(msg.date)}</div>`;
            lastDate = msg.date;
        }

        if (
            currentFolders.length > 1 &&
            position === 'bottom' &&
            msg.sourceFolder &&
            lastRenderedSourceFolder !== null &&
            msg.sourceFolder !== lastRenderedSourceFolder
        ) {
            html += `<div class="source-boundary">Continued from: ${escapeHTML(msg.sourceFolder)}</div>`;
        }
        if (position === 'bottom') {
            lastRenderedSourceFolder = msg.sourceFolder || null;
        }

        const isMe = msg.sender.includes(MY_NAME);
        const senderColor = isMe ? 'var(--bubble-text-me)' : stringToColor(msg.sender);
        const senderHtml = `<span class="sender-name ${isMe ? 'sender-me' : ''}" style="color:${isMe ? 'inherit' : senderColor}; opacity: ${isMe ? 0.8 : 1}">${escapeHTML(msg.sender)}</span>`;

        html += `
            <div class="msg ${isMe ? 'msg-me' : 'msg-them'}"
                 id="msg-${msg.id}"
                 data-id="${msg.id}"
                 data-ts="${msg.timestamp}"
                 data-seq="${msg.seq}"
                 data-date="${escapeHTML(msg.date)}">
                ${senderHtml}
                ${formatMessageContent(msg)}
                <div class="msg-meta">${escapeHTML(msg.time)}</div>
            </div>
        `;
    });

    if (position === 'bottom') {
        container.insertAdjacentHTML('beforeend', html);
        dedupeAdjacentDateDividers(container);
    } else {
        container.insertAdjacentHTML('afterbegin', html);
        dedupeAdjacentDateDividers(container);
        restoreAnchor(container, anchor);
    }
}

function dedupeAdjacentDateDividers(container) {
    const dividers = container.querySelectorAll('.date-divider');
    let prevDate = null;
    dividers.forEach(div => {
        const date = div.dataset.date;
        if (date === prevDate) {
            div.remove();
        } else {
            prevDate = date;
        }
    });
}

function handleMediaScroll() {
    const container = document.getElementById('drawerContent');
    if (
        !renderState.mediaLoading &&
        renderState.mediaHasMore &&
        container.scrollHeight > container.clientHeight &&
        container.scrollHeight - container.scrollTop <= container.clientHeight + 200
    ) {
        renderMediaDrawer(false);
    }
}

function buildMediaItemsHTML(items, tab) {
    let html = '';
    items.forEach(item => {
        const safeId = getSafeId(`${item.folder}/${item.filename}`);
        const safePath = escapeHTML(item.path);
        const safeFilename = escapeHTML(item.filename);

        if (tab === 'images') {
            const thumbSrc = item.thumb ? escapeHTML(item.thumb) : safePath;
            html += `<div class="grid-item">
                        <div class="grid-content">
                            <img src="${thumbSrc}" data-full-src="${safePath}" loading="lazy" data-filename="${safeFilename}" data-msg-id="${item.id}">
                        </div>
                        <button type="button" class="item-jump-btn" data-jump-id="${item.id}" title="Go to message" aria-label="Go to message">${JUMP_ICON_SVG}</button>
                     </div>`;
        } else if (tab === 'videos') {
            const posterAttr = item.thumb ? ` poster="${escapeHTML(item.thumb)}"` : '';
            const srcAttr = item.thumb ? safePath : `${safePath}#t=0.1`;
            html += `<div class="grid-item video-item" id="vid-${safeId}" data-vid-id="${safeId}">
                        <div class="grid-content">
                            <video data-src="${srcAttr}"${posterAttr} preload="none" muted playsinline></video>
                            <div class="mini-play-btn">▶</div>
                        </div>
                        <button class="item-menu-btn video-menu-btn">⋮</button>
                        <div class="ctx-menu" id="menu-${safeId}" style="display:none;">
                            <button class="ctx-menu-item" data-action="jump" data-msg-id="${item.id}">Go to message</button>
                            <button class="ctx-menu-item" data-action="open" data-path="${safePath}">Full Screen</button>
                            <button class="ctx-menu-item" data-action="download" data-path="${safePath}" data-filename="${safeFilename}">Download</button>
                        </div>
                     </div>`;
        } else if (tab === 'audio') {
            html += buildVoicePlayerHTML(`drawer-${item.id}`, item.path, item.filename, {
                sender: item.sender,
                date: item.date,
                msgId: item.id
            }, item.duration);
        } else {
            const sender = item.sender || 'Unknown';
            const isMe = sender.includes(MY_NAME);
            const senderColor = isMe ? 'var(--accent-color)' : stringToColor(sender);
            const dateFormatted = formatDateDDMMYYYY(item.date || '');
            const sizeText = formatFileSize(item.fileSize);
            html += `<div class="doc-drawer-card">
                        <div class="voice-drawer-top">
                            <span class="voice-sender" style="color:${senderColor}">${escapeHTML(sender)}</span>
                            <div class="voice-drawer-right">
                                <span class="voice-date">${escapeHTML(dateFormatted)}</span>
                                <button type="button" class="jump-msg-btn compact" data-jump-id="${item.id}" title="Go to message" aria-label="Go to message">${JUMP_ICON_SVG}</button>
                            </div>
                        </div>
                        <a href="${safePath}" target="_blank" class="doc-card">
                            <div class="doc-icon">${escapeHTML(item.ext)}</div>
                            <div class="doc-meta">
                                <div class="doc-name" title="${safeFilename}">${safeFilename}</div>
                                ${sizeText ? `<div class="doc-size">${sizeText}</div>` : ''}
                            </div>
                        </a>
                     </div>`;
        }
    });
    return html;
}

async function renderMediaDrawer(reset = false) {
    if (!currentChatID || !currentFolders.length) return;
    const container = document.getElementById('drawerContent');
    if (!container) return;

    const chatKey = getChatKey(currentFolders);
    const activeTab = currentTab;
    const cacheKey = `${chatKey}::${activeTab}`;

    if (reset) {
        stopActivePreview();
        if (voiceState.el && container.contains(voiceState.el)) {
            resetVoicePlayer();
        }
        if (videoObserver) videoObserver.disconnect();
        mediaAbortController = abortController(mediaAbortController);
        renderState.mediaLoading = false;
        renderState.drawerDirty = false;
        renderState.mediaOffset = 0;
        renderState.mediaHasMore = true;
        container.innerHTML = '';
        container.scrollTop = 0;

        if (activeTab === 'images' || activeTab === 'videos') {
            container.className = 'drawer-content media-grid';
        } else {
            container.className = 'drawer-content doc-list';
        }

        const cached = lruGet(mediaCache, cacheKey);
        if (cached) {
            renderState.mediaOffset = cached.offset;
            renderState.mediaHasMore = cached.hasMore;

            if (cached.items.length === 0) {
                container.innerHTML = `<div class="empty-drawer-msg">No ${activeTab} found in this chat</div>`;
                return;
            }

            container.insertAdjacentHTML('beforeend', buildMediaItemsHTML(cached.items, activeTab));
            if (activeTab === 'videos') observeLazyVideos(container);
            return;
        }
    }

    if (renderState.mediaLoading || !renderState.mediaHasMore) return;

    const mediaSeq = ++renderState.activeMediaSeq;
    const chunkSize = MEDIA_CHUNK_SIZES[activeTab] || 30;
    renderState.mediaLoading = true;
    mediaAbortController = new AbortController();

    try {
        const data = await apiFetch('media', {
            folders: currentFolders,
            type: activeTab,
            limit: chunkSize,
            offset: renderState.mediaOffset
        }, mediaAbortController.signal);

        if (mediaSeq !== renderState.activeMediaSeq || activeTab !== currentTab) return;

        const items = data.items || [];
        renderState.mediaHasMore = Boolean(data.has_more);
        renderState.mediaOffset += items.length;

        const existing = lruGet(mediaCache, cacheKey) || { items: [], offset: 0, hasMore: true };
        const updatedCache = {
            items: reset ? items.slice() : existing.items.concat(items),
            offset: renderState.mediaOffset,
            hasMore: renderState.mediaHasMore
        };
        lruSet(mediaCache, cacheKey, updatedCache, MAX_MEDIA_CACHE);

        if (items.length === 0 && reset) {
            container.innerHTML = `<div class="empty-drawer-msg">No ${activeTab} found in this chat</div>`;
            return;
        }

        container.insertAdjacentHTML('beforeend', buildMediaItemsHTML(items, activeTab));
        if (activeTab === 'videos') observeLazyVideos(container);
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error('Failed loading media drawer:', err);
        }
    } finally {
        if (mediaSeq === renderState.activeMediaSeq) {
            renderState.mediaLoading = false;
            if (
                activeTab === currentTab &&
                renderState.mediaHasMore &&
                container.children.length > 0 &&
                container.scrollHeight <= container.clientHeight + 20
            ) {
                renderMediaDrawer(false);
            }
        }
    }
}

window.playPreview = (id) => {
    const container = document.getElementById(`vid-${id}`);
    if (!container) return;
    const video = container.querySelector('video');
    const btn = container.querySelector('.mini-play-btn');

    if (video.paused) {
        stopActivePreview();
        if (!voiceAudio.paused) voiceAudio.pause();

        if (!video.src && video.dataset.src) {
            video.src = video.dataset.src;
        }

        video.currentTime = 0;
        video.muted = true;
        activePreviewVideo = video;
        video.play().then(() => {
            if (btn) btn.style.display = 'none';
            activePreviewTimeout = setTimeout(() => {
                if (activePreviewVideo === video) stopActivePreview();
            }, 5000);
        }).catch(() => {
            if (activePreviewVideo === video) activePreviewVideo = null;
        });
    } else {
        stopActivePreview();
    }
};

window.toggleMenu = (event, id, anchorEl = null) => {
    if (event) event.stopPropagation();

    const allMenus = document.querySelectorAll('.ctx-menu');
    const targetMenu = document.getElementById(`menu-${id}`);
    if (!targetMenu) return;

    allMenus.forEach(m => {
        if (m !== targetMenu) m.style.display = 'none';
    });

    if (targetMenu.style.display !== 'none') {
        targetMenu.style.display = 'none';
        return;
    }

    const anchor = anchorEl || (event && event.target.closest('.video-menu-btn'));
    if (!anchor) return;

    // Account for transformed ancestor containing block on mobile
    const drawer = document.getElementById('mediaDrawer');
    let offsetTop = 0;
    let offsetLeft = 0;
    let maxRight = window.innerWidth;
    let maxBottom = window.innerHeight;

    if (drawer) {
        const dStyle = getComputedStyle(drawer);
        if (dStyle.transform && dStyle.transform !== 'none') {
            const dRect = drawer.getBoundingClientRect();
            offsetTop = dRect.top;
            offsetLeft = dRect.left;
            maxRight = dRect.right;
            maxBottom = dRect.bottom;
        }
    }

    const btnRect = anchor.getBoundingClientRect();

    // Temporarily display to measure exact width/height
    targetMenu.style.visibility = 'hidden';
    targetMenu.style.display = 'block';
    const menuRect = targetMenu.getBoundingClientRect();

    let top = btnRect.bottom + 4;
    if (top + menuRect.height > maxBottom - 8) {
        top = btnRect.top - menuRect.height - 4; // Flip upward if near bottom
    }
    top = Math.max(offsetTop + 8, top);

    let left = btnRect.right - menuRect.width;
    left = Math.max(offsetLeft + 8, Math.min(left, maxRight - menuRect.width - 8));

    targetMenu.style.top = `${top - offsetTop}px`;
    targetMenu.style.left = `${left - offsetLeft}px`;
    targetMenu.style.right = 'auto';
    targetMenu.style.visibility = 'visible';
};

window.openVideo = (path) => {
    window.open(path, '_blank');
};

window.downloadFile = (path, name) => {
    const link = document.createElement('a');
    link.href = path;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
};

window.switchTab = (el, tab) => {
    if (currentTab === tab && !renderState.drawerDirty) return;
    currentTab = tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    if (el) el.classList.add('active');
    renderMediaDrawer(true);
};

window.toggleMerge = (event, baseName) => {
    event.stopPropagation();
    const key = `chronicle_merge_${baseName}`;
    const isMerged = localStorage.getItem(key) === 'true';
    localStorage.setItem(key, isMerged ? 'false' : 'true');

    if (isMerged && currentChatID === baseName) {
        resetVoicePlayer();
        document.getElementById('messageContainer').innerHTML = '';
        document.getElementById('chatTitle').innerText = 'Select a Chat';
        currentChatID = null;
        currentFolders = [];
        renderState.drawerDirty = false;
        const drawerContent = document.getElementById('drawerContent');
        if (drawerContent) drawerContent.innerHTML = '';
    }

    renderSidebar(globalSidebarEntries);
};

async function handleSearch(query) {
    if (!currentChatID || !currentFolders.length) return;
    const container = document.getElementById('messageContainer');

    searchAbortController = abortController(searchAbortController);
    resetVoicePlayer();

    if (!query) {
        renderState.isSearching = false;
        const cached = lruGet(chatLatestCache, getChatKey(currentFolders));
        if (cached) {
            chatAbortController = abortController(chatAbortController);
            renderState.isHistoryView = false;
            applyLatestChatData(container, cached);
            updateJumpButton();
        } else if (globalValidGroups[currentChatID]) {
            loadMergedChat(currentChatID);
        } else {
            loadChat(currentChatID);
        }
        return;
    }

    const loadSeq = ++renderState.activeLoadSeq;
    renderState.isSearching = true;
    container.innerHTML = '<div class="loading-indicator">Searching history...</div>';
    searchAbortController = new AbortController();

    try {
        const data = await apiFetch('search', {
            folders: currentFolders,
            q: query,
            limit: 250
        }, searchAbortController.signal);

        if (loadSeq !== renderState.activeLoadSeq) return;

        const matches = data.matches || [];
        container.innerHTML = '';

        if (matches.length === 0) {
            container.innerHTML = '<div class="loading-indicator">No matches found.</div>';
            return;
        }

        let html = '';
        matches.forEach(msg => {
            const isMe = msg.sender.includes(MY_NAME);
            const content = formatMessageContent(msg, query);
            const senderColor = isMe ? 'var(--bubble-text-me)' : stringToColor(msg.sender);
            const senderHtml = `<span class="sender-name ${isMe ? 'sender-me' : ''}" style="color:${isMe ? 'inherit' : senderColor}; opacity: ${isMe ? 0.8 : 1}">${escapeHTML(msg.sender)}</span>`;

            html += `
                <div class="msg ${isMe ? 'msg-me' : 'msg-them'} search-result-item" data-id="${msg.id}">
                    ${senderHtml}
                    ${content}
                    <div class="msg-meta">${escapeHTML(msg.time)} - ${escapeHTML(msg.date)}</div>
                </div>
            `;
        });
        container.innerHTML = html;

        if (data.capped) {
            const notice = document.createElement('div');
            notice.textContent = 'Only the first 250 matches are shown. Please refine your search.';
            notice.style.padding = '12px';
            notice.style.margin = '16px auto';
            notice.style.textAlign = 'center';
            notice.style.backgroundColor = 'rgba(255, 255, 255, 0.05)';
            notice.style.color = 'var(--text-secondary)';
            notice.style.borderRadius = '8px';
            notice.style.fontSize = '13px';
            notice.style.border = '1px solid rgba(255, 255, 255, 0.1)';
            notice.style.width = '80%';
            container.appendChild(notice);
        }
    } catch (err) {
        if (err.name === 'AbortError' || loadSeq !== renderState.activeLoadSeq) return;
        console.error('Search error:', err);
        container.innerHTML = '<div class="loading-indicator">Search failed.</div>';
    }
}

function escapeHTML(str) {
    if (!str) return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function highlightHTMLTextNodes(html, query) {
    if (!query || !html) return html;
    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(&(?:#\\d+|#x[\\da-f]+|[a-z]+);)|(${escapedQuery})`, 'gi');
    return html
        .split(/(<[^>]+>)/g)
        .map((part, idx) => {
            if (idx % 2 === 1) return part; // Never touch HTML tags
            return part.replace(re, (m, entity, hit) => entity ? entity : `<span class="highlight">${hit}</span>`);
        })
        .join('');
}

function applyInlineMarkdown(escapedSegment) {
    let out = escapedSegment;
    // Bold: *text*
    out = out.replace(/(^|[\s(\[{_~>;])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=$|[\s)\]}.,!?:;_~<])/g, '$1<strong>$2</strong>');
    // Italic: _text_
    out = out.replace(/(^|[\s(\[{*~>;])_([^\s_](?:[^_\n]*[^\s_])?)_(?=$|[\s)\]}.,!?:;*~<])/g, '$1<em>$2</em>');
    // Strikethrough: ~text~
    out = out.replace(/(^|[\s(\[{*_>;])~([^\s~](?:[^~\n]*[^\s~])?)~(?=$|[\s)\]}.,!?:;*_<])/g, '$1<del>$2</del>');
    return out;
}

function formatWhatsAppText(rawText, highlightQuery = '') {
    if (!rawText) return '';

    // Split out code blocks, inline code, and URLs so markdown doesn't mangle them
    const tokenRe = /(```[\s\S]+?```|`[^`\n]+`|https?:\/\/[^\s<>]+)/g;
    const parts = rawText.split(tokenRe);

    const html = parts.map((part, idx) => {
        if (!part) return '';

        if (idx % 2 === 1) {
            if (part.startsWith('```') && part.endsWith('```') && part.length >= 6) {
                const inner = escapeHTML(part.slice(3, -3).replace(/^\n/, ''));
                return `<pre class="wa-codeblock"><code>${inner}</code></pre>`;
            }
            if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
                return `<code class="wa-code">${escapeHTML(part.slice(1, -1))}</code>`;
            }
            if (/^https?:\/\//i.test(part)) {
                // Keep trailing punctuation outside the link
                const match = part.match(/^(.*?)([.,!?:;)\]]*)$/);
                const url = match ? match[1] : part;
                const trail = match ? match[2] : '';
                const safeUrl = escapeHTML(url);
                return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="wa-link">${safeUrl}</a>${escapeHTML(trail)}`;
            }
        }

        const formatted = applyInlineMarkdown(escapeHTML(part));
        return formatted.replace(/\n/g, '<br>');
    }).join('');

    return highlightQuery ? highlightHTMLTextNodes(html, highlightQuery) : html;
}

function formatMessageContent(msg, highlightQuery = '') {
    if (!msg.isMedia) {
        return formatWhatsAppText(msg.text, highlightQuery);
    }

    const captionHtml = msg.cleanText
        ? `<div class="media-caption">${formatWhatsAppText(msg.cleanText, highlightQuery)}</div>`
        : '';

    if (msg.isMissing) {
        return `
            <div class="media-container">
                <div class="missing-file">
                    <div style="font-size:20px">⚠️</div>
                    <div style="font-weight:bold; font-size:11px; margin-top:4px">MISSING</div>
                    <div style="font-size:9px; opacity:0.7">${escapeHTML(msg.filename)}</div>
                </div>
            </div>
            ${captionHtml}
        `;
    }

    const fullPath = `${encodeURIComponent(msg.folder)}/${encodeURIComponent(msg.filename)}`;
    const safeFilename = escapeHTML(msg.filename);

    if (msg.mediaType === 'image') {
        const thumbSrc = msg.thumb ? escapeHTML(msg.thumb) : fullPath;
        return `
            <div class="media-container">
                <img src="${thumbSrc}" data-full-src="${fullPath}" loading="lazy" data-filename="${safeFilename}" data-msg-id="${msg.id}">
            </div>
            ${captionHtml}
        `;
    }

    if (msg.mediaType === 'video') {
        const posterAttr = msg.thumb ? ` poster="${escapeHTML(msg.thumb)}"` : '';
        const preloadAttr = msg.thumb ? 'none' : 'metadata';
        const videoSrc = msg.thumb ? fullPath : `${fullPath}#t=0.1`;
        return `
            <div class="media-container">
                <video controls preload="${preloadAttr}"${posterAttr} src="${videoSrc}"></video>
            </div>
            ${captionHtml}
        `;
    }

    if (msg.mediaType === 'audio') {
        return `
            ${buildVoicePlayerHTML(`msg-${msg.id}`, fullPath, msg.filename, null, msg.duration)}
            ${captionHtml}
        `;
    }

    const sizeText = formatFileSize(msg.fileSize);
    return `
        ${captionHtml}
        <a href="${fullPath}" target="_blank" class="doc-card">
            <div class="doc-icon">${escapeHTML((msg.filename || '').split('.').pop())}</div>
            <div class="doc-meta">
                <div class="doc-name" title="${safeFilename}">${safeFilename}</div>
                ${sizeText ? `<div class="doc-size">${sizeText}</div>` : ''}
            </div>
        </a>
    `;
}

function renderSidebar(entries) {
    const listContainer = document.getElementById('chatList');
    if (!listContainer) return;
    listContainer.innerHTML = '';
    sidebarIndex = [];

    const fragment = document.createDocumentFragment();

    entries.forEach(entry => {
        if (entry.type === 'standalone') {
            const div = document.createElement('div');
            div.className = 'chat-item';
            div.id = `chat-item-${getSafeId(entry.id)}`;
            div.onclick = () => loadChat(entry.id);
            let preview = entry.lastMsg || '';
            if (preview.length > 50) preview = preview.substring(0, 50) + '...';
            const stats = globalFolderStats[entry.id];
            const dateStr = stats ? stats.lastDate : '';
            div.innerHTML = `
                <div class="chat-info"><h4>${escapeHTML(entry.id)}</h4><p>${escapeHTML(preview)}</p></div>
                <div style="font-size:11px; color:#666;">${escapeHTML(dateStr)}</div>
            `;
            fragment.appendChild(div);
            sidebarIndex.push({
                el: div,
                nameLower: entry.id.toLowerCase(),
                groupContainer: null,
                isHeader: false
            });
        } else if (entry.type === 'group') {
            const isMerged = localStorage.getItem(`chronicle_merge_${entry.id}`) === 'true';

            const groupContainer = document.createElement('div');
            groupContainer.className = 'group-container';

            const headerDiv = document.createElement('div');
            headerDiv.className = `chat-item group-header ${isMerged ? 'clickable' : 'unclickable'}`;
            headerDiv.id = `chat-item-${getSafeId(entry.id)}`;

            if (isMerged) {
                headerDiv.onclick = (e) => {
                    if (e.target.closest('.merge-toggle')) return;
                    loadMergedChat(entry.id);
                };
            }

            let preview = entry.lastMsg || '';
            if (preview.length > 50) preview = preview.substring(0, 50) + '...';

            const btnHtml = `<button class="merge-toggle ${isMerged ? 'on' : 'off'}" onclick="window.toggleMerge(event, '${escapeHTML(entry.id)}')">${isMerged ? 'Merged' : 'Merge'}</button>`;

            headerDiv.innerHTML = `
                <div class="chat-info" style="width:100%;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                        <h4 style="margin:0; font-size:15px; color:var(--text-highlight); font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHTML(entry.id)}</h4>
                        ${btnHtml}
                    </div>
                    <p style="margin:0; font-size:13px; color:var(--text-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHTML(preview)}</p>
                </div>
            `;
            groupContainer.appendChild(headerDiv);

            const groupEntry = {
                container: groupContainer,
                headerEl: headerDiv,
                headerNameLower: entry.id.toLowerCase(),
                siblings: []
            };

            if (!isMerged) {
                const siblingsContainer = document.createElement('div');
                siblingsContainer.className = 'group-siblings';
                entry.folders.forEach(f => {
                    const stats = globalFolderStats[f.id] || { timestamp: 0, lastMsg: '', lastDate: '' };
                    const siblingDiv = document.createElement('div');
                    siblingDiv.className = 'chat-item sibling-item';
                    siblingDiv.id = `chat-item-${getSafeId(f.id)}`;
                    siblingDiv.onclick = () => loadChat(f.id);
                    let sibPreview = stats.lastMsg || '';
                    if (sibPreview.length > 50) sibPreview = sibPreview.substring(0, 50) + '...';
                    siblingDiv.innerHTML = `
                        <div class="chat-info"><h4>${escapeHTML(f.id)}</h4><p>${escapeHTML(sibPreview)}</p></div>
                        <div style="font-size:11px; color:#666;">${escapeHTML(stats.lastDate)}</div>
                    `;
                    siblingsContainer.appendChild(siblingDiv);
                    groupEntry.siblings.push({
                        el: siblingDiv,
                        nameLower: f.id.toLowerCase()
                    });
                });
                groupContainer.appendChild(siblingsContainer);
            }

            fragment.appendChild(groupContainer);
            sidebarIndex.push({
                el: groupContainer,
                isGroup: true,
                group: groupEntry
            });
        }
    });

    listContainer.appendChild(fragment);
}

function filterContacts(query) {
    const q = query.trim().toLowerCase();

    for (let i = 0; i < sidebarIndex.length; i++) {
        const item = sidebarIndex[i];
        if (!item.isGroup) {
            item.el.style.display = (!q || item.nameLower.includes(q)) ? 'flex' : 'none';
            continue;
        }

        const g = item.group;
        const headerMatches = !q || g.headerNameLower.includes(q);
        let anySiblingMatches = false;

        for (let j = 0; j < g.siblings.length; j++) {
            const sib = g.siblings[j];
            const show = !q || sib.nameLower.includes(q);
            sib.el.style.display = show ? 'flex' : 'none';
            if (show) anySiblingMatches = true;
        }

        g.headerEl.style.display = headerMatches ? 'flex' : 'none';
        g.container.style.display = (headerMatches || anySiblingMatches) ? 'block' : 'none';
    }
}

function stringToColor(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const c = (hash & 0x00FFFFFF).toString(16).toUpperCase();
    return '#' + '000000'.substring(0, 6 - c.length) + c;
}

window.loadChat = loadChat;
window.loadMergedChat = loadMergedChat;
window.resetSearchState = () => { renderState.isSearching = false; };
