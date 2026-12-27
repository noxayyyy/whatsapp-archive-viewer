import { SCAN_TOKEN, MY_NAME } from './config.php';

const MSG_CHUNK_SIZE = 50;
const MEDIA_CHUNK_SIZE = 30;
const MAX_DOM_MSGS = 200;

let currentChatID = null;
let currentFolders = [];
let currentTab = 'images';
let globalValidGroups = {};
let globalFolderStats = {};
let globalSidebarEntries = [];
let lastRenderedSourceFolder = null;

let renderState = {
    firstCursor: null,
    lastCursor: null,
    hasMoreBefore: false,
    hasMoreAfter: false,
    isLoadingMsgs: false,
    mediaOffset: 0,
    mediaHasMore: false,
    mediaLoading: false,
    isSearching: false,
    isHistoryView: false,
    activeLoadSeq: 0
};

const getSafeId = (str) => {
    const bytes = new TextEncoder().encode(str);
    const binString = Array.from(bytes, (byte) => String.fromCodePoint(byte)).join('');
    return btoa(binString).replace(/[^a-zA-Z0-9]/g, '');
};

async function apiFetch(action, params = {}) {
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
        }
    });

    if (!res.ok) {
        throw new Error(`API error (${res.status}) on ${action}`);
    }
    return res.json();
}

// --- MOBILE NAVIGATION HELPERS ---
window.closeMobileChat = () => {
    const chatArea = document.getElementById('chatArea');
    if (chatArea) chatArea.classList.remove('active');
    const drawer = document.getElementById('mediaDrawer');
    if (drawer) drawer.classList.remove('active');
    const searchBox = document.getElementById('msgSearch');
    if (searchBox) searchBox.value = '';
    renderState.isSearching = false;
};

window.toggleDrawer = () => {
    const drawer = document.getElementById('mediaDrawer');
    if (!drawer) return;
    const isOpening = !drawer.classList.contains('active');
    drawer.classList.toggle('active');
    if (isOpening) {
        renderMediaDrawer(true);
    }
};

document.addEventListener('DOMContentLoaded', () => {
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
            timeout = setTimeout(() => handleSearch(e.target.value.trim()), 300);
        });
    }

    document.getElementById('messageContainer').addEventListener('scroll', handleMessageScroll);
    document.getElementById('drawerContent').addEventListener('scroll', handleMediaScroll);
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

async function openChatSession(displayID, folders) {
    currentChatID = displayID;
    currentFolders = folders;
    const loadSeq = ++renderState.activeLoadSeq;

    // Slide chat into view on mobile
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
    lastRenderedSourceFolder = null;

    document.querySelectorAll('.chat-item').forEach(el => el.classList.remove('active'));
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

    const container = document.getElementById('messageContainer');
    container.innerHTML = '<div class="loading-indicator">Loading chat...</div>';

    try {
        const data = await apiFetch('messages', {
            folders: currentFolders,
            dir: 'latest',
            limit: MSG_CHUNK_SIZE
        });

        if (loadSeq !== renderState.activeLoadSeq) return;

        renderState.firstCursor = data.first_cursor;
        renderState.lastCursor = data.last_cursor;
        renderState.hasMoreBefore = data.has_more_before;
        renderState.hasMoreAfter = data.has_more_after;

        container.innerHTML = '';
        renderMessageChunk(data.messages, 'bottom');
        container.scrollTop = container.scrollHeight;

        setTimeout(() => {
            if (loadSeq === renderState.activeLoadSeq) {
                renderMediaDrawer(true);
            }
        }, 100);
    } catch (err) {
        if (loadSeq !== renderState.activeLoadSeq) return;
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

    renderState.isSearching = false;
    renderState.isHistoryView = true;
    renderState.isLoadingMsgs = true;
    lastRenderedSourceFolder = null;

    document.getElementById('msgSearch').value = '';
    const container = document.getElementById('messageContainer');
    container.innerHTML = '<div class="loading-indicator">Jumping to message...</div>';

    try {
        const data = await apiFetch('around', {
            folders: currentFolders,
            msg_id: msgId,
            limit: MSG_CHUNK_SIZE
        });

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
        if (loadSeq !== renderState.activeLoadSeq) return;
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

    // Load older messages when near top
    if (container.scrollTop <= 40 && renderState.hasMoreBefore && renderState.firstCursor) {
        renderState.isLoadingMsgs = true;
        try {
            const c = renderState.firstCursor;
            const data = await apiFetch('messages', {
                folders: currentFolders,
                dir: 'before',
                limit: MSG_CHUNK_SIZE,
                cursor_ts: c.ts,
                cursor_seq: c.seq,
                cursor_id: c.id
            });
            if (loadSeq !== renderState.activeLoadSeq) return;

            if (data.messages.length > 0) {
                renderMessageChunk(data.messages, 'top');
                renderState.firstCursor = data.first_cursor;
            }
            renderState.hasMoreBefore = data.has_more_before;
            pruneDOM('bottom');
        } catch (err) {
            console.error('Failed loading older messages:', err);
        } finally {
            if (loadSeq === renderState.activeLoadSeq) {
                renderState.isLoadingMsgs = false;
            }
        }
    }
    // Load newer messages when near bottom
    else if (
        container.scrollHeight - container.scrollTop <= container.clientHeight + 100 &&
        renderState.hasMoreAfter &&
        renderState.lastCursor
    ) {
        renderState.isLoadingMsgs = true;
        try {
            const c = renderState.lastCursor;
            const data = await apiFetch('messages', {
                folders: currentFolders,
                dir: 'after',
                limit: MSG_CHUNK_SIZE,
                cursor_ts: c.ts,
                cursor_seq: c.seq,
                cursor_id: c.id
            });
            if (loadSeq !== renderState.activeLoadSeq) return;

            if (data.messages.length > 0) {
                renderMessageChunk(data.messages, 'bottom');
                renderState.lastCursor = data.last_cursor;
            }
            renderState.hasMoreAfter = data.has_more_after;
            pruneDOM('top');
        } catch (err) {
            console.error('Failed loading newer messages:', err);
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

function pruneDOM(direction) {
    const container = document.getElementById('messageContainer');
    const msgEls = container.querySelectorAll('.msg');
    if (msgEls.length <= MAX_DOM_MSGS) return;

    const toRemove = msgEls.length - MAX_DOM_MSGS;
    const children = Array.from(container.children);

    if (direction === 'top') {
        let removedHeight = 0;
        let removedMsgs = 0;
        for (let i = 0; i < children.length && removedMsgs < toRemove; i++) {
            const el = children[i];
            removedHeight += el.offsetHeight;
            if (el.classList.contains('msg')) removedMsgs++;
            el.remove();
        }
        // Clean stray leading dividers handled by next prepend
        container.scrollTop = Math.max(0, container.scrollTop - removedHeight);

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
}

function renderMessageChunk(chunk, position) {
    const container = document.getElementById('messageContainer');
    const oldScrollHeight = container.scrollHeight;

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
        const newScrollHeight = container.scrollHeight;
        container.scrollTop = newScrollHeight - oldScrollHeight;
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

async function renderMediaDrawer(reset = false) {
    if (!currentChatID || !currentFolders.length) return;
    const container = document.getElementById('drawerContent');
    if (!container) return;

    if (reset) {
        container.innerHTML = '';
        renderState.mediaOffset = 0;
        renderState.mediaHasMore = true;
        if (currentTab === 'images' || currentTab === 'videos') {
            container.className = 'drawer-content media-grid';
        } else {
            container.className = 'drawer-content doc-list';
        }
    }

    if (renderState.mediaLoading || !renderState.mediaHasMore) return;

    const loadSeq = renderState.activeLoadSeq;
    const activeTab = currentTab;
    renderState.mediaLoading = true;

    try {
        const data = await apiFetch('media', {
            folders: currentFolders,
            type: activeTab,
            limit: MEDIA_CHUNK_SIZE,
            offset: renderState.mediaOffset
        });

        if (loadSeq !== renderState.activeLoadSeq || activeTab !== currentTab) return;

        const items = data.items || [];
        renderState.mediaHasMore = Boolean(data.has_more);
        renderState.mediaOffset += items.length;

        if (items.length === 0 && reset) {
            container.innerHTML = `<div style="padding:40px 16px; text-align:center; color:var(--text-secondary); width:100%; grid-column:1/-1;">No ${activeTab} found in this chat</div>`;
            return;
        }

        let html = '';
        items.forEach(item => {
            const safeId = getSafeId(`${item.folder}/${item.filename}`);

            if (activeTab === 'images') {
                html += `<div class="grid-item">
                            <div class="grid-content">
                                <img src="${item.path}" loading="lazy" onclick="window.open('${item.path}')">
                            </div>
                         </div>`;
            } else if (activeTab === 'videos') {
                html += `<div class="grid-item video-item" id="vid-${safeId}">
                            <div class="grid-content">
                                <video src="${item.path}#t=0.1" preload="metadata" muted playsinline></video>
                                <div class="mini-play-btn" onclick="window.playPreview('${safeId}')">▶</div>
                            </div>
                            <button class="item-menu-btn video-menu-btn" onclick="window.toggleMenu(event, '${safeId}')">⋮</button>
                            <div class="ctx-menu" id="menu-${safeId}" style="display:none;">
                                <button class="ctx-menu-item" onclick="window.openVideo('${item.path}')">Full Screen</button>
                                <button class="ctx-menu-item" onclick="window.downloadFile('${item.path}', '${item.filename.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}')">Download</button>
                            </div>
                         </div>`;
            } else {
                html += `<a href="${item.path}" target="_blank" class="doc-card">
                            <div class="doc-icon">${escapeHTML(item.ext)}</div>
                            <span>${escapeHTML(item.filename)}</span>
                         </a>`;
            }
        });

        container.insertAdjacentHTML('beforeend', html);
    } catch (err) {
        console.error('Failed loading media drawer:', err);
    } finally {
        if (loadSeq === renderState.activeLoadSeq) {
            renderState.mediaLoading = false;
        }
    }
}

window.playPreview = (id) => {
    const container = document.getElementById(`vid-${id}`);
    if (!container) return;
    const video = container.querySelector('video');
    const btn = container.querySelector('.mini-play-btn');

    if (video.paused) {
        document.querySelectorAll('video').forEach(v => {
            if (v !== video) {
                v.pause();
                v.currentTime = 0;
                if (v.nextElementSibling) v.nextElementSibling.style.display = 'flex';
            }
        });

        video.currentTime = 0;
        video.muted = true;
        video.play().then(() => {
            btn.style.display = 'none';
            setTimeout(() => {
                video.pause();
                video.currentTime = 0;
                btn.style.display = 'flex';
            }, 5000);
        }).catch(() => {});
    } else {
        video.pause();
        btn.style.display = 'flex';
    }
};

window.toggleMenu = (event, id) => {
    if (event) event.stopPropagation();

    const allMenus = document.querySelectorAll('.ctx-menu');
    const targetMenu = document.getElementById(`menu-${id}`);

    allMenus.forEach(m => {
        if (m !== targetMenu) m.style.display = 'none';
    });

    if (targetMenu.style.display === 'none') {
        if (event && event.currentTarget) {
            const btnRect = event.currentTarget.getBoundingClientRect();
            targetMenu.style.top = (btnRect.bottom + 5) + 'px';
            targetMenu.style.right = (window.innerWidth - btnRect.right) + 'px';
            targetMenu.style.left = 'auto';
        }

        targetMenu.style.display = 'block';
        const menuRect = targetMenu.getBoundingClientRect();
        if (menuRect.bottom > window.innerHeight) {
            targetMenu.style.top = (window.innerHeight - menuRect.height) + 'px';
        }
        if (menuRect.left < 0) {
            targetMenu.style.right = (window.innerWidth - menuRect.width) + 'px';
        }
    } else {
        targetMenu.style.display = 'none';
    }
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
        document.getElementById('messageContainer').innerHTML = '';
        document.getElementById('chatTitle').innerText = 'Select a Chat';
        currentChatID = null;
        currentFolders = [];
    }

    renderSidebar(globalSidebarEntries);
};

async function handleSearch(query) {
    if (!currentChatID || !currentFolders.length) return;
    const container = document.getElementById('messageContainer');

    if (!query) {
        renderState.isSearching = false;
        if (globalValidGroups[currentChatID]) {
            loadMergedChat(currentChatID);
        } else {
            loadChat(currentChatID);
        }
        return;
    }

    const loadSeq = ++renderState.activeLoadSeq;
    renderState.isSearching = true;
    container.innerHTML = '<div class="loading-indicator">Searching history...</div>';

    try {
        const data = await apiFetch('search', {
            folders: currentFolders,
            q: query,
            limit: 250
        });

        if (loadSeq !== renderState.activeLoadSeq) return;

        const matches = data.matches || [];
        container.innerHTML = '';

        if (matches.length === 0) {
            container.innerHTML = '<div class="loading-indicator">No matches found.</div>';
            return;
        }

        const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(`(${escapedQuery})(?![^<>]*>)(?![^&;]*;)`, 'gi');

        let html = '';
        matches.forEach(msg => {
            const isMe = msg.sender.includes(MY_NAME);
            let content = formatMessageContent(msg);

            if (!msg.isMedia) {
                content = content.replace(regex, '<span class="highlight">$1</span>');
            }

            const senderColor = isMe ? 'var(--bubble-text-me)' : stringToColor(msg.sender);
            const senderHtml = `<span class="sender-name ${isMe ? 'sender-me' : ''}" style="color:${isMe ? 'inherit' : senderColor}; opacity: ${isMe ? 0.8 : 1}">${escapeHTML(msg.sender)}</span>`;

            html += `
                <div class="msg ${isMe ? 'msg-me' : 'msg-them'} search-result-item" onclick="window.jumpToMessage(${msg.id})">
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
        if (loadSeq !== renderState.activeLoadSeq) return;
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

function formatMessageContent(msg) {
    const safeText = escapeHTML(msg.text);
    const safeCleanText = escapeHTML(msg.cleanText);

    if (!msg.isMedia) return safeText.replace(/\n/g, '<br>');

    if (msg.isMissing) {
        return `
            <div class="media-container">
                <div class="missing-file">
                    <div style="font-size:20px">⚠️</div>
                    <div style="font-weight:bold; font-size:11px; margin-top:4px">MISSING</div>
                    <div style="font-size:9px; opacity:0.7">${escapeHTML(msg.filename)}</div>
                </div>
            </div>
            ${safeCleanText}
        `;
    }

    const fullPath = `${encodeURIComponent(msg.folder)}/${encodeURIComponent(msg.filename)}`;

    if (msg.mediaType === 'image') {
        return `
            <div class="media-container">
                <img src="${fullPath}" loading="lazy" onclick="window.open('${fullPath}')">
            </div>
            ${safeCleanText}
        `;
    }

    if (msg.mediaType === 'video') {
        return `
            <div class="media-container">
                <video controls preload="metadata" src="${fullPath}#t=0.1"></video>
            </div>
            ${safeCleanText}
        `;
    }

    return `
        ${safeCleanText}
        <a href="${fullPath}" target="_blank" class="doc-card">
            <div class="doc-icon">${escapeHTML((msg.filename || '').split('.').pop())}</div>
            <div style="overflow:hidden; text-overflow:ellipsis;">${escapeHTML(msg.filename)}</div>
        </a>
    `;
}

function renderSidebar(entries) {
    const listContainer = document.getElementById('chatList');
    if (!listContainer) return;
    listContainer.innerHTML = '';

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
            listContainer.appendChild(div);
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
                });
                groupContainer.appendChild(siblingsContainer);
            }

            listContainer.appendChild(groupContainer);
        }
    });
}

function filterContacts(query) {
    const items = document.querySelectorAll('.chat-item');
    items.forEach(item => {
        const h4 = item.querySelector('h4');
        if (h4) {
            const name = h4.innerText.toLowerCase();
            item.style.display = name.includes(query.toLowerCase()) ? 'flex' : 'none';
        }
    });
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
