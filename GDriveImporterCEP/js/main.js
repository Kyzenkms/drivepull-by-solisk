// FIX: Ensure require is available in CEP environment
if (typeof require === 'undefined' && typeof window.require !== 'undefined') {
    window.require = window.require;
}

const nodeRequire = (typeof require !== 'undefined') ? require : 
                    (typeof window !== 'undefined' && window.require ? window.require : 
                    (typeof window !== 'undefined' && window.cep && window.cep.require ? window.cep.require : null));

if (!nodeRequire) {
    console.error('CRITICAL: Node.js integration not detected. Ensure manifest.xml has --enable-nodejs');
}

const fs = nodeRequire ? nodeRequire('fs') : null;
const path = nodeRequire ? nodeRequire('path') : null;
const os = nodeRequire ? nodeRequire('os') : null;
const https = nodeRequire ? nodeRequire('https') : null;
const http = nodeRequire ? nodeRequire('http') : null;

// Persistent HTTPS agent — reuses TCP/TLS connections across requests.
const httpsAgent = https ? new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 6,
    timeout: 10000
}) : null;

/**
 * SECURITY: Generate a unique Device ID for license binding
 */
function getDeviceId() {
    // Sanitize hostname to avoid non-standard characters that break fetch headers
    const name = os.hostname() || 'unknown-device';
    return name.replace(/[^\x00-\x7F]/g, "") || 'unknown-device';
}

// Reliable Path Resolution for CEP
function getExtRoot() {
    try {
        const cs = new CSInterface();
        return cs.getSystemPath(SystemPath.EXTENSION);
    } catch (e) {
        return __dirname; // Fallback
    }
}

const root_path = getExtRoot();
const Auth = nodeRequire(path.join(root_path, 'js', 'auth.js'));
const CONF = nodeRequire(path.join(root_path, 'js', 'config.js'));

/**
 * GLOBAL PERSISTENCE: Shared license store across all AE versions
 */
const GLOBAL_STORE_PATH = (path && os) ? path.join(os.homedir(), '.drivepull') : '';
if (GLOBAL_STORE_PATH && fs && !fs.existsSync(GLOBAL_STORE_PATH)) {
    try { fs.mkdirSync(GLOBAL_STORE_PATH, { recursive: true }); } catch (e) {}
}
const LICENSE_FILE = GLOBAL_STORE_PATH ? path.join(GLOBAL_STORE_PATH, 'license.txt') : '';

function saveLicenseGlobal(key) {
    try {
        if (LICENSE_FILE && fs) {
            fs.writeFileSync(LICENSE_FILE, key, 'utf8');
        }
        localStorage.setItem('dp_license_key', key); // Sync to local as well
        CONF.LICENSE_KEY = key;
    } catch (e) {
        console.error("Global save failed", e);
    }
}

function getLicenseGlobal() {
    try {
        if (LICENSE_FILE && fs && fs.existsSync(LICENSE_FILE)) {
            const key = fs.readFileSync(LICENSE_FILE, 'utf8').trim();
            if (key) {
                localStorage.setItem('dp_license_key', key);
                return key;
            }
        }
    } catch (e) { }
    return localStorage.getItem('dp_license_key') || 'DEMO';
}

// Update runtime license to global value
CONF.LICENSE_KEY = getLicenseGlobal();

// Cache Setup
const CACHE_DIR = (path && os) ? path.join(os.tmpdir(), 'DrivePullPro') : '';
if (CACHE_DIR && fs && !fs.existsSync(CACHE_DIR)) {
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch(e) {}
}

// SETTINGS: Custom Download Path
let activeDownloadPath = localStorage.getItem('dp_download_path') || CACHE_DIR;
if (activeDownloadPath && fs && !fs.existsSync(activeDownloadPath)) {
    try { fs.mkdirSync(activeDownloadPath, { recursive: true }); } catch (e) { activeDownloadPath = CACHE_DIR; }
}

/**
 * UI BINDINGS
 */
const grid = document.getElementById('grid');
const searchInput = document.getElementById('addrBar');
const goBtn = document.getElementById('goBtn');
const backBtn = document.getElementById('backBtn');
const statusMsg = document.getElementById('statusMsg');
const breadText = document.getElementById('breadText');
const importBtn = document.getElementById('importBtn');
const queuePanel = document.getElementById('importQueue');
const queueListEl = document.getElementById('queueList');
const queueTitleEl = document.getElementById('queueTitle');
const mainStarBtn = document.getElementById('mainStarBtn');
const loginBtn = document.getElementById('loginBtn');
const refreshBtn = document.getElementById('refreshBtn');
const settingsBtn = document.getElementById('settingsBtn');

/**
 * STATE MANAGEMENT
 */
let files = [];
let selectedFiles = [];
let navHistory = [{ id: 'recent', name: 'Recent History' }];
let currentFolderId = 'recent';
let currentFolderMeta = null;
const previewPlayer = new Audio();

// In-memory folder cache — makes back navigation and revisits instant.
// Entries expire after 30s so stale data is never shown too long.
const _folderCache = new Map();
const FOLDER_CACHE_TTL = 30000;
function getFolderCache(key) {
    const e = _folderCache.get(key);
    if (e && Date.now() - e.ts < FOLDER_CACHE_TTL) return e.data;
    _folderCache.delete(key);
    return null;
}
function setFolderCache(key, data) {
    _folderCache.set(key, { data, ts: Date.now() });
    if (_folderCache.size > 15) { // Evict oldest when over limit (low-end RAM friendly)
        const oldest = [..._folderCache.keys()][0];
        _folderCache.delete(oldest);
    }
}
function bustFolderCache(key) { _folderCache.delete(key); }

// PERSISTENT QUEUE (History) — capped at 50 to avoid memory issues on restart
let downloadQueue = [];

// Throttled render — coalesces rapid chunk updates into one paint per animation frame
let _queueRenderScheduled = false;
function scheduleRenderQueue() {
    if (_queueRenderScheduled) return;
    _queueRenderScheduled = true;
    requestAnimationFrame(() => {
        _queueRenderScheduled = false;
        renderQueuePanel();
    });
}
try {
    const savedQueue = localStorage.getItem('dp_download_history');
    if (savedQueue) {
        downloadQueue = JSON.parse(savedQueue).slice(-50).map(item => ({ ...item, progress: (item.status === 'done' ? 100 : 0) }));
    }
} catch (e) { }

let isProcessingQueue = false;

function saveQueueHistory() {
    try {
        const history = downloadQueue.map(item => ({
            id: item.id,
            name: item.name,
            thumbnailLink: item.thumbnailLink || '',
            status: item.status === 'downloading' ? 'failed' : item.status,
            timestamp: item.timestamp || Date.now()
        })).slice(-50); // Keep last 50
        localStorage.setItem('dp_download_history', JSON.stringify(history));
    } catch (e) { }
}

// PERFORMANCE: Folder Content Cache — capped at 50 entries (LRU) to protect low-end PC RAM
const FolderCache = {
    _data: {},
    _order: [],
    get: function (id) { return this._data[id] || null; },
    set: function (id, files, name = null) {
        if (!this._data[id]) {
            this._order.push(id);
            if (this._order.length > 25) {
                const evict = this._order.shift();
                delete this._data[evict];
            }
        }
        this._data[id] = { files, name };
    }
};

/**
 * CLOUD SYNC: DrivePull Cloud Data (Favorites & History)
 */
async function syncCloudData(action = 'pull', localData = null) {
    if (!Auth.getToken() || CONF.LICENSE_KEY === 'DEMO') return null;

    try {
        const fileName = 'drivepull_sync.json';
        if (action === 'push') {
            const content = JSON.stringify(localData);
            const res = await apiGet('/sync', { action: 'push', content });
            return res;
        } else {
            const res = await apiGet('/sync', { action: 'pull' });
            if (res && res.favs) {
                Favs._save(res.favs, false); // Save locally without pushing back
                FolderHistory._save(res.history, false);
                return res;
            }
        }
    } catch (e) {
        console.error("Cloud Sync Error:", e);
    }
    return null;
}

// PERSISTENCE: Folder Navigation History
const FolderHistory = {
    _load: function () { try { return JSON.parse(localStorage.getItem('dp_history') || '[]'); } catch (e) { return []; } },
    _save: function (a, push = true) {
        try {
            localStorage.setItem('dp_history', JSON.stringify(a.slice(0, 30)));
            if (push) syncCloudData('push', { favs: Favs.getAll(), history: a });
        } catch (e) { }
    },
    add: function (f) {
        if (!f || f.id === 'root') return;
        let a = this._load();
        a = a.filter(i => i.id !== f.id);
        a.unshift({ id: f.id, name: f.name, timestamp: Date.now() });
        this._save(a);
    },
    getAll: function () { return this._load(); }
};

/**
 * FAVORITES (localStorage + Cloud Sync)
 */
const Favs = {
    _load: function () { try { return JSON.parse(localStorage.getItem('dp_favs') || '[]'); } catch (e) { return []; } },
    _save: function (a, push = true) {
        try {
            localStorage.setItem('dp_favs', JSON.stringify(a));
            if (push) syncCloudData('push', { favs: a, history: FolderHistory.getAll() });
        } catch (e) { }
    },
    getAll: function () { return this._load(); },
    isFav: function (id) { var a = this._load(); for (var i = 0; i < a.length; i++) { if (a[i].id === id) return true; } return false; },
    toggle: function (f) {
        var a = this._load(), idx = -1;
        for (var i = 0; i < a.length; i++) { if (a[i].id === f.id) { idx = i; break; } }
        if (idx > -1) a.splice(idx, 1);
        else a.unshift({ id: f.id, name: f.name, mimeType: f.mimeType, thumbnailLink: f.thumbnailLink || '' });
        this._save(a);
        return idx === -1;
    }
};

/**
 * Updates the license status badge in the UI.
 */
function updateStatusBadge() {
    // Public/free mode — no license badge or usage tracker
}

function updateUsageTracker() {
    // Public/free mode — no usage tracker
}

/**
 * CORE INITIALIZATION
 */
async function initApp() {
    // 1. Start Background Sync (Non-blocking)
    CONF.sync();

    // 2. Resume Boot immediately
    Auth.init();
    updateStatusBadge();

    // 3. Sync Cloud Data (Favs/History) if logged in
    syncCloudData('pull');

    const loginScreen = document.getElementById('loginScreen');
    const googleGate = document.getElementById('googleGate');
    const startLoginBtn = document.getElementById('startLoginBtn');
    const loginStatus = document.getElementById('loginStatus');

    function checkAuth() {
        const token = Auth.getToken();

        if (!token) {
            loginScreen.style.display = 'flex';
            if (googleGate) googleGate.style.display = 'block';
            if (loginStatus) {
                loginStatus.style.display = 'none';
                loginStatus.textContent = '';
            }
        } else {
            loginScreen.style.display = 'none';
            showRecents();
        }
    }

    startLoginBtn.onclick = () => {
        const sid = Auth.startLogin();
        console.log("Started Login Session:", sid);

        // Clear top-level messages (like 'Signed Out')
        const wrap = document.getElementById('loginStatusWrap');
        if (wrap) wrap.innerHTML = '';

        const updateStatus = (current, max, err) => {
            let statusHtml = `
                <div style="text-align:center; animation: bubbleIn 0.4s ease-out;">
                    <div class="spinner" style="margin:0 auto 10px;"></div>
                    <p style="color:var(--accent); font-weight:700; font-size:11px; margin-bottom:4px; text-transform:uppercase; letter-spacing:1px;">Waiting for Sign-in...</p>
                    <p style="font-size:10px; opacity:0.5">Attempt ${current} of ${max}</p>
            `;

            if (err) {
                statusHtml += `<p style="color:var(--error); font-size:10px; margin-top:8px;">⚠️ ${err}</p>`;
            }

            statusHtml += `</div>`;
            loginStatus.innerHTML = statusHtml;

            // Hide the sign-in button while waiting
            startLoginBtn.style.display = 'none';
        };

        updateStatus(0, 60, null);

        Auth.pollSession(sid, updateStatus).then(() => {
            loginStatus.innerHTML = '<div class="status-bubble">Authorized! Syncing...</div>';
            setTimeout(() => {
                checkAuth();
                startLoginBtn.style.display = 'block'; // Reset for next time if needed
                loginStatus.innerHTML = '';
            }, 1000);
        }).catch(err => {
            startLoginBtn.style.display = 'block';
            loginStatus.innerHTML = `
                <div style="text-align:center; animation: bubbleIn 0.4s ease-out;">
                    <p style="color:var(--error); font-size:11px; margin-bottom:10px;">❌ Timeout: ${err}</p>
                    <button onclick="window.location.reload()" class="pill-btn primary" style="height:28px; font-size:10px; padding:0 15px;">Retry Login</button>
                </div>
            `;
        });
    };

    loginBtn.onclick = () => {
        if (!Auth.getToken()) {
            loginScreen.style.display = 'flex';
        } else {
            showCustomModal(
                'Sign Out?',
                'You are currently connected to Google. Would you like to sign out of DrivePull Pro?',
                () => {
                    Auth.logout();
                    // Premium Floating Status Message
                    const wrap = document.getElementById('loginStatusWrap');
                    if (wrap) wrap.innerHTML = '<div class="status-bubble">Successfully Signed Out</div>';

                    // Reset State
                    files = [];
                    selectedFiles = [];
                    grid.innerHTML = '';
                    navHistory = [{ id: 'recent', name: 'Recent History' }];

                    // Reset UI Gate
                    checkAuth();
                }
            );
        }
    };

    // Global Search / Paste Link
    goBtn.onclick = () => {
        const val = searchInput.value.trim();
        if (!val) return;
        const id = extractId(val);
        if (id) navigateTo(id, 'Loading Link...');
        else searchDrive(val);
        searchInput.value = '';
    };

    searchInput.onkeydown = (e) => { if (e.key === 'Enter') goBtn.onclick(); };

    // Back Navigation — guard prevents empty history crash
    backBtn.onclick = () => {
        if (navHistory.length > 1) {
            navHistory.pop();
            const prev = navHistory[navHistory.length - 1];
            if (prev && prev.id) navigateTo(prev.id, prev.name, true);
        }
        backBtn.disabled = navHistory.length <= 1;
    };

    // Import Queue Initiation
    importBtn.onclick = () => {
        const valid = selectedFiles.filter(f => !f.mimeType.includes('folder'));
        if (valid.length > 0) {
            addToQueue(valid);
            selectedFiles = [];
            grid.querySelectorAll('.card.selected').forEach(c => c.classList.remove('selected'));
            updateImportBtn();
        }
    };

    // Refresh Logic (Clear Cache)
    if (refreshBtn) {
        refreshBtn.onclick = () => {
            delete FolderCache._data[currentFolderId];
            if (currentFolderId === 'favs') showFavorites();
            else if (currentFolderId === 'recent') showRecents();
            else navigateTo(currentFolderId, breadText.textContent, true);
        };
    }

    // Tab Navigation
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.onclick = () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const tab = btn.dataset.tab;
            if (tab === 'recent') showRecents();
            else if (tab === 'fav') showFavorites();
            else if (tab === 'queue') showDownloads();
        };
    });

    // Settings Modal Logic
    const settingsModal = document.getElementById('settingsModal');
    const downloadPathInput = document.getElementById('downloadPathInput');
    const browsePathBtn = document.getElementById('browsePathBtn');
    const saveSettingsBtn = document.getElementById('saveSettingsBtn');
    const closeSettings = document.getElementById('closeSettings');
    const clearHistoryBtn = document.getElementById('clearHistoryBtn');
    const clearRecentFoldersBtn = document.getElementById('clearRecentFoldersBtn');

    settingsBtn.onclick = () => {
        downloadPathInput.value = activeDownloadPath;
        settingsModal.style.display = 'flex';
    };

    closeSettings.onclick = () => settingsModal.style.display = 'none';

    browsePathBtn.onclick = () => {
        const cs = new CSInterface();
        cs.evalScript(`Folder.selectDialog("Select Download Location").fsName`, (res) => {
            if (res && res !== "EvalScript error." && res !== "null") {
                downloadPathInput.value = res.replace(/\\/g, '/');
            }
        });
    };

    saveSettingsBtn.onclick = () => {
        const newPath = downloadPathInput.value;
        if (newPath) {
            activeDownloadPath = newPath;
            localStorage.setItem('dp_download_path', newPath);
        }
        settingsModal.style.display = 'none';
    };

    clearHistoryBtn.onclick = () => {
        downloadQueue = downloadQueue.filter(i => ['pending', 'downloading', 'importing'].includes(i.status));
        saveQueueHistory();
        if (currentFolderId === 'queue') showDownloads();
        setStatus('Download history cleared');
    };

    clearRecentFoldersBtn.onclick = () => {
        localStorage.removeItem('dp_history');
        if (currentFolderId === 'recent') showRecents();
        setStatus('Navigation history cleared');
    };

    // Grid/List Toggle
    const viewToggleBtn = document.getElementById('viewToggleBtn');
    let viewMode = 'grid'; // 'grid' or 'list'
    viewToggleBtn.onclick = () => {
        viewMode = (viewMode === 'grid') ? 'list' : 'grid';
        grid.className = (viewMode === 'list') ? 'list-view' : 'grid';
        // Optional: Update icon
        const icon = document.getElementById('viewIcon');
        if (viewMode === 'list') {
            icon.innerHTML = '<path d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z"/>';
        } else {
            icon.innerHTML = '<path d="M3 3h7v7H3zm0 11h7v7H3zm11-11h7v7h-7zm0 11h7v7h-7z" />';
        }
    };

    // Type Filters
    let currentTypeFilter = 'all';
    document.querySelectorAll('.chip').forEach(chip => {
        chip.onclick = () => {
            document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            currentTypeFilter = chip.dataset.type;
            applyFilters();
        };
    });

    function applyFilters() {
        if (currentTypeFilter === 'all') {
            renderCards(files);
        } else {
            const filtered = files.filter(f => {
                const mime = f.mimeType.toLowerCase();
                if (currentTypeFilter === 'folder') return mime.includes('folder');
                if (currentTypeFilter === 'video') return mime.includes('video');
                if (currentTypeFilter === 'image') return mime.includes('image');
                if (currentTypeFilter === 'audio') return mime.includes('audio');
                if (currentTypeFilter === 'doc') return !mime.includes('folder') && !mime.includes('video') && !mime.includes('image') && !mime.includes('audio');
                return true;
            });
            renderCards(filtered);
        }
    }

    // Speed Boost: Scroll listener for virtual pagination
    const gridScroll = document.getElementById('gridScroll');
    if (gridScroll) {
        gridScroll.onscroll = () => {
            // Load more cards when scrolled within 120px of the bottom
            if (gridScroll.scrollHeight - gridScroll.scrollTop - gridScroll.clientHeight < 120) {
                if (renderedCount < currentRenderedList.length) {
                    renderCards(currentRenderedList, true);
                }
            }
        };
    }

    // Initial Status Check
    checkAuth();

    // Failover & Local Mode wiring
    function isLocalMode() {
        return localStorage.getItem('dp_local_mode') === 'true';
    }

    function updateConnectionModeUI() {
        const label = document.getElementById('connectionModeLabel');
        const settingsBtnLocal = document.getElementById('switchLocalSettingsBtn');
        const loginBtnLocal = document.getElementById('toggleLocalLoginBtn');
        const banner = document.getElementById('failoverBanner');
        const local = isLocalMode();
        if (label) label.textContent = local ? 'Local Mode (Direct Google)' : 'Server (Proxy)';
        if (settingsBtnLocal) settingsBtnLocal.textContent = local ? 'Switch to Server' : 'Switch to Local';
        if (loginBtnLocal) loginBtnLocal.textContent = local ? 'Switch to Server Auth' : 'Switch to Local Auth (No Server)';
        if (banner && local) banner.style.display = 'none';
    }

    function switchToLocalMode(enable = true) {
        localStorage.setItem('dp_local_mode', enable ? 'true' : 'false');
        updateConnectionModeUI();
        setStatus(enable ? 'Switched to Local Mode' : 'Switched to Server Mode', 'var(--success)');
        if (enable && !Auth.getToken()) {
            loginScreen.style.display = 'flex';
        }
    }

    const switchLocalBannerBtn = document.getElementById('switchLocalBannerBtn');
    if (switchLocalBannerBtn) switchLocalBannerBtn.onclick = () => switchToLocalMode(true);

    const switchLocalSettingsBtn = document.getElementById('switchLocalSettingsBtn');
    if (switchLocalSettingsBtn) switchLocalSettingsBtn.onclick = () => switchToLocalMode(!isLocalMode());

    const toggleLocalLoginBtn = document.getElementById('toggleLocalLoginBtn');
    if (toggleLocalLoginBtn) toggleLocalLoginBtn.onclick = () => switchToLocalMode(!isLocalMode());

    updateConnectionModeUI();
}

/**
 * BROWSING & NAVIGATION
 */
function navigateTo(id, name, isBack = false) {
    currentFolderId = id;
    currentFolderMeta = { id, name, mimeType: 'application/vnd.google-apps.folder' };
    breadText.textContent = name;

    // Clear old selection when entering new folder
    selectedFiles = [];
    updateImportBtn();
    showInspector(null);

    if (!isBack && (navHistory.length === 0 || navHistory[navHistory.length - 1].id !== id)) {
        navHistory.push({ id, name });
    }

    if (id !== 'root' && id !== 'recent' && id !== 'favs' && id !== 'search') {
        FolderHistory.add({ id, name });
    }

    updateMainStar();

    // Check Cache
    const cached = FolderCache.get(id);
    if (cached) {
        // Handle both old (array) and new (object) cache formats
        const cachedFiles = Array.isArray(cached) ? cached : cached.files;
        const cachedName = (!Array.isArray(cached) && cached.name) ? cached.name : null;

        files = cachedFiles;
        if (cachedName) {
            name = cachedName;
            breadText.textContent = name;
            currentFolderMeta.name = name;
        }

        renderCards(files);
        setStatus(`${files.length} items (cached)`);
        if (id === 'root') breadText.textContent = 'My Drive';
        return;
    }

    setStatus('Syncing...');

    apiGet('/browse', { folderId: id }).then(async data => {
        if (data.error) throw new Error(data.error);
        if (data.usage) updateUsageTracker(data.usage);

        files = data.files || [];
        let realFolderName = data.folderName;

        // FALLBACK: If proxy hasn't been updated to return folderName, fetch it manually
        if (!realFolderName || realFolderName === 'Unknown Folder') {
            try {
                // If we're entering a link search, try to find the folder name
                const meta = await apiGet('/browse', { q: `id = '${id}'` });
                if (meta.files && meta.files.length > 0) {
                    realFolderName = meta.files[0].name;
                }
            } catch (e) { }
        }

        // Final sanity check for name
        realFolderName = realFolderName || (id === 'root' ? 'My Drive' : (name !== 'Loading Link...' ? name : 'Unknown Folder'));

        // Save to cache with the real name
        FolderCache.set(id, files, realFolderName);

        // UPDATE UI
        breadText.textContent = realFolderName;
        currentFolderMeta.name = realFolderName;

        // Also update history entry if it was generic
        if (navHistory.length > 0 && navHistory[navHistory.length - 1].id === id) {
            navHistory[navHistory.length - 1].name = realFolderName;
        }
        if (id !== 'root' && id !== 'recent' && id !== 'favs' && id !== 'search') {
            FolderHistory.add({ id, name: realFolderName });
        }

        renderCards(files);
        setStatus(`${files.length} items`);
        if (id === 'recent') breadText.textContent = 'Recent History';
    })
        .catch(err => {
            console.error("Browse Error:", err);
            if (err.usage) updateUsageTracker(err.usage);
            setStatus(`Error: ${err.message}`, '#ea4335');
        });
}

function searchDrive(query) {
    currentFolderId = 'search';
    updateMainStar();
    setStatus(`Searching...`);

    apiGet('/browse', {
        q: `name contains '${query.replace(/'/g, "\\'")}' and trashed = false`
    }).then(data => {
        if (data.usage) updateUsageTracker(data.usage);
        files = data.files || [];
        renderCards(files);
        setStatus(`Results: ${files.length}`);
        breadText.textContent = `Search: ${query}`;
    }).catch(err => {
        console.error("Search failed:", err);
        if (err.usage) updateUsageTracker(err.usage);
        setStatus('Search failed', '#ea4335');
    });
}

function showFavorites() {
    currentFolderId = 'favs';
    updateMainStar();
    files = Favs.getAll();
    breadText.textContent = 'Favorites';
    renderCards(files);
    setStatus(`${files.length} stars`);
}

function showRecents() {
    currentFolderId = 'recent';
    updateMainStar();
    const history = FolderHistory.getAll();
    files = history.map(h => ({ ...h, mimeType: 'application/vnd.google-apps.folder' }));
    breadText.textContent = 'Recent History';
    renderCards(files);
    setStatus(`${files.length} folders visited`);
}

function showDownloads() {
    currentFolderId = 'queue';
    updateMainStar();
    breadText.textContent = 'Downloads';

    // Convert queue to a format renderCards understands
    const displayFiles = downloadQueue.map(item => ({
        id: item.id,
        name: item.name,
        thumbnailLink: item.thumbnailLink || '',
        mimeType: 'application/octet-stream', // Generic file icon
        status: item.status,
        progress: item.progress,
        isQueueItem: true
    })).reverse(); // Newest first

    files = displayFiles;
    renderCards(files);
    setStatus(`${files.length} items in history`);
}

async function apiGet(endpoint, params = {}, { forceRefresh = false } = {}) {
    let token = Auth.getToken();
    if (!token) throw new Error('Auth Required');

    // ── Browse cache: return instantly on repeat navigation ──
    const isBrowse = endpoint === '/browse';
    if (isBrowse && !forceRefresh) {
        const cacheKey = endpoint + JSON.stringify(params);
        const cached = getFolderCache(cacheKey);
        if (cached) {
            console.log('[Cache] HIT:', cacheKey.substring(0, 60));
            return cached;
        }
    }

    const doFetch = async (accessToken) => {
        // Local Mode: call Google Drive API directly without VPS/Vercel proxy
        if (localStorage.getItem('dp_local_mode') === 'true' && isBrowse) {
            const fields = encodeURIComponent('files(id,name,mimeType,size,thumbnailLink)');
            let gUrl = '';
            if (params.folderId) {
                const q = encodeURIComponent(`'${params.folderId}' in parents and trashed = false`);
                gUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=folder,name&supportsAllDrives=true&includeItemsFromAllDrives=true`;
            } else if (params.q) {
                gUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(params.q)}&fields=${fields}&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`;
            }
            if (gUrl) {
                return fetch(gUrl, {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
            }
        }

        // Reduced from 15s → 8s: faster failure detection
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        let baseUrl = CONF.PROXY_BROWSE_URL;
        if (endpoint === '/validate') baseUrl = CONF.PROXY_VALIDATE_URL;

        // Don't include cache-busting timestamp for browse — it prevents server-side caching.
        // Only include it for mutations (validate, sync).
        const bustCache = !isBrowse;
        const queryParams = new URLSearchParams({ ...(bustCache ? { t: Date.now() } : {}), ...params });
        const url = `${baseUrl}?${queryParams.toString()}`;

        let currentKey = CONF.LICENSE_KEY;
        const gateInput = document.getElementById('licenseInput');
        const modalInput = document.getElementById('licenseKeyInput');

        if (endpoint === '/validate') {
            const gVal = (gateInput && gateInput.value) ? gateInput.value.trim() : '';
            const mVal = (modalInput && modalInput.value) ? modalInput.value.trim() : '';
            currentKey = (gateInput && gateInput.offsetParent) ? gVal : (mVal || CONF.LICENSE_KEY || gVal || 'DEMO');
        }

        try {
            const res = await fetch(url, {
                signal: controller.signal,
                headers: {
                    'Authorization': `Bearer ${accessToken}`.replace(/[^\x00-\x7F]/g, ""),
                    'X-Internal-Key': String(CONF.INTERNAL_KEY || '').replace(/[^\x00-\x7F]/g, ""),
                    'X-License-Key': String(currentKey || 'DEMO').replace(/[^\x00-\x7F]/g, ""),
                    'X-Device-Id': String(getDeviceId()).replace(/[^\x00-\x7F]/g, ""),
                    'X-Deactivate-Device': params.deactivateNow ? 'true' : 'false'
                }
            });
            clearTimeout(timeout);
            return res;
        } catch (err) {
            clearTimeout(timeout);
            const banner = document.getElementById('failoverBanner');
            const msg = document.getElementById('failoverMsg');
            if (banner && localStorage.getItem('dp_local_mode') !== 'true') {
                if (msg) msg.textContent = err.name === 'AbortError'
                    ? '⚠️ Server timed out (VPS may be offline).'
                    : '⚠️ Cannot reach server (VPS offline).';
                banner.style.display = 'flex';
            }
            throw err.name === 'AbortError' ? new Error('Request Timed Out') : err;
        }
    };

    const parseResponse = async (res) => {
        const text = await res.text();
        if (!res.ok) {
            try {
                const e = JSON.parse(text);
                const err = new Error(e.error || `Error ${res.status}`);
                if (e.usage) err.usage = e.usage;
                err.status = res.status;
                throw err;
            } catch (pErr) {
                if (pErr.usage || pErr.status) throw pErr;
                const snippet = text.trim().substring(0, 50);
                const err = new Error(`Server Error ${res.status}${snippet ? ': ' + snippet : ''}`);
                err.status = res.status;
                throw err;
            }
        }
        try {
            return text ? JSON.parse(text) : {};
        } catch (e) {
            if (res.status === 200) return { files: [], error: "No data returned" };
            throw new Error(`Parse Error ${res.status}`);
        }
    };

    // First attempt
    let res = await doFetch(token);

    // AUTO-REFRESH on 401 or 403 (expired token)
    if ((res.status === 401 || res.status === 403) && Auth._tokenCache && Auth._tokenCache.refresh_token) {
        console.log('[Auth] Got 401/403 — auto-refreshing token and retrying...');
        try {
            token = await Auth.refreshAccess();
            res = await doFetch(token); // Retry with fresh token
        } catch (refreshErr) {
            console.error('[Auth] Token refresh failed:', refreshErr);
            throw new Error('Session expired. Please sign in again.');
        }
    }

    const result = await parseResponse(res);

    // Store successful browse results in cache
    if (isBrowse && result) {
        const cacheKey = endpoint + JSON.stringify(params);
        setFolderCache(cacheKey, result);
    }

    return result;
}


/**
 * ADMIN LOGGING & EVENTS
 */
async function logEvent(type, metadata = '') {
    try {
        const payload = {
            day: new Date().toISOString(),
            type: type,
            metadata: metadata,
            user_id: localStorage.getItem('dp_user_email') || 'anonymous',
            device_id: getDeviceId()
        };

        // Send to Supabase via Proxy to keep keys hidden (or directly if allowed)
        fetch(`${CONF.SUPABASE_URL}/rest/v1/app_events`, {
            method: 'POST',
            headers: {
                'apikey': CONF.SUPABASE_ANON_KEY,
                'Authorization': `Bearer ${CONF.SUPABASE_ANON_KEY}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=minimal'
            },
            body: JSON.stringify(payload)
        }).catch(e => console.log("Log fail silent"));
    } catch (e) { }
}

/**
 * UI RENDERING SYSTEM
 */
let currentRenderedList = [];
let renderedCount = 0;
const CHUNK_SIZE = 30;

function renderCards(list, append = false) {
    const emptyState = document.getElementById('emptyState');
    const emptyMsg = document.getElementById('emptyMsg');

    if (!append) {
        grid.innerHTML = '';
        currentRenderedList = list;
        renderedCount = 0;
        
        // Reset scroll position of container when loading new folder
        const scrollContainer = document.getElementById('gridScroll');
        if (scrollContainer) scrollContainer.scrollTop = 0;
    }

    if (currentRenderedList.length === 0) {
        emptyState.style.display = 'flex';
        if (currentFolderId === 'queue') emptyMsg.textContent = 'No download history';
        else if (currentFolderId === 'favs') emptyMsg.textContent = 'No favorites yet';
        else emptyMsg.textContent = 'No files found';
        return;
    }
    emptyState.style.display = 'none';

    const chunk = currentRenderedList.slice(renderedCount, renderedCount + CHUNK_SIZE);
    if (chunk.length === 0) return;

    const fragment = document.createDocumentFragment();
    chunk.forEach(f => {
        const isFolder = f.mimeType.includes('folder');
        const card = document.createElement('div');
        card.className = 'card';
        if (Favs.isFav(f.id)) card.classList.add('is-fav');

        const isFav = Favs.isFav(f.id);
        card.innerHTML = `
            <div class="card-thumb">
                ${f.thumbnailLink ? `<img src="${f.thumbnailLink}" loading="lazy">` : `<div style="font-size:32px">${isFolder ? '📁' : (f.isQueueItem ? '📥' : '📄')}</div>`}
                ${f.isQueueItem && f.status !== 'done' ? `
                    <div style="position:absolute; bottom:0; left:0; width:100%; height:4px; background:rgba(0,0,0,0.5);">
                        <div style="width:${f.progress}%; height:100%; background:var(--accent);"></div>
                    </div>
                ` : ''}
            </div>
            <div class="card-footer">
                <span class="card-name">${f.name}</span>
                ${f.isQueueItem ? `<span style="font-size:8px; opacity:0.5; text-transform:uppercase;">${f.status}</span>` : ''}
            </div>
            <button class="card-star-btn ${isFav ? 'active' : ''}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                </svg>
            </button>
        `;

        const star = card.querySelector('.card-star-btn');
        star.onclick = (e) => {
            e.stopPropagation();
            const added = Favs.toggle(f);
            star.classList.toggle('active', added);
            card.classList.toggle('is-fav', added);
            if (currentFolderId === 'favs' && !added) showFavorites();
        };

        card.onclick = (e) => {
            e.stopPropagation(); // Prevent grid click
            if (e.ctrlKey || e.metaKey) {
                card.classList.toggle('selected');
                const idx = selectedFiles.findIndex(sf => sf.id === f.id);
                if (idx > -1) selectedFiles.splice(idx, 1);
                else selectedFiles.push(f);
            } else {
                grid.querySelectorAll('.card.selected').forEach(c => c.classList.remove('selected'));
                card.classList.add('selected');
                selectedFiles = [f];
                showInspector(f);
            }
            updateImportBtn();
        };

        setupPrefetch(card, f, isFolder);

        card.ondblclick = (e) => {
            e.stopPropagation();
            if (isFolder) navigateTo(f.id, f.name);
            else addToQueue([f]);
        };

        fragment.appendChild(card);
    });

    grid.appendChild(fragment);
    renderedCount += chunk.length;

    // Trigger subfolders warm checks if any
    warmSubfolders(chunk);
}

// Clear selection on background click
grid.parentElement.onclick = () => {
    grid.querySelectorAll('.card.selected').forEach(c => c.classList.remove('selected'));
    selectedFiles = [];
    showInspector(null);
    updateImportBtn();
};

// DOM Elements for Inspector
const fileNameEl = document.getElementById('fileName');
const fileMetaEl = document.getElementById('fileMeta');
const thumbImgEl = document.getElementById('thumbImg');
const thumbPlaceholderEl = document.getElementById('thumbPlaceholder');

// Audio handled by global previewPlayer

function showInspector(f) {
    const audioPreview = document.getElementById('audioPreview');
    const playPreviewBtn = document.getElementById('playPreviewBtn');
    const previewStatus = document.getElementById('previewStatus');

    // Stop any current preview
    if (previewPlayer) {
        previewPlayer.pause();
        previewPlayer.src = '';
    }

    if (!f) {
        fileNameEl.textContent = 'Select a file';
        fileMetaEl.innerHTML = '';
        thumbImgEl.style.display = 'none';
        thumbPlaceholderEl.style.display = 'flex';
        audioPreview.style.display = 'none';
        return;
    }

    fileNameEl.textContent = f.name;
    const mbSize = f.size ? (f.size / (1024 * 1024)).toFixed(1) : null;

    fileMetaEl.innerHTML =
        `<b>Source:</b> Google Drive<br>` +
        `<b>Type:</b> ${f.mimeType.split('.').pop()}<br>` +
        (mbSize ? `<b>Size:</b> ${mbSize} MB` : '');

    if (f.thumbnailLink) {
        thumbImgEl.src = f.thumbnailLink.replace('=s220', '=s800');
        thumbImgEl.style.display = 'block';
        thumbPlaceholderEl.style.display = 'none';
    } else {
        thumbImgEl.style.display = 'none';
        thumbPlaceholderEl.style.display = 'flex';
    }

    // AUDIO PREVIEW LOGIC
    const isAudio = f.mimeType.includes('audio') || f.name.endsWith('.mp3') || f.name.endsWith('.wav');
    if (isAudio) {
        audioPreview.style.display = 'block';
        playPreviewBtn.style.background = 'var(--accent)';
        playPreviewBtn.style.opacity = '1';
        playPreviewBtn.style.cursor = 'pointer';
        playPreviewBtn.title = 'Click to Preview';
        previewStatus.textContent = 'Ready';
        playPreviewBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';

        playPreviewBtn.onclick = async () => {
                // Toggle Stop
                if (previewPlayer.src && !previewPlayer.paused) {
                    previewPlayer.pause();
                    previewPlayer.currentTime = 0;
                    previewStatus.textContent = 'Stopped';
                    playPreviewBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
                    return;
                }

                previewStatus.textContent = 'Loading...';
                playPreviewBtn.disabled = true;

                let token;
                try { token = await Auth.getFreshToken(); } catch (e) { token = Auth.getToken(); }
                if (!token) {
                    setStatus('Log in to preview', 'var(--error)');
                    playPreviewBtn.disabled = false;
                    return;
                }

                try {
                    // Lightweight check — Vercel only handles tiny JSON, NOT audio bytes
                    const res = await fetch(`${CONF.PROXY_PREVIEW_URL}?fileId=${f.id}`, {
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'X-Internal-Key': CONF.INTERNAL_KEY,
                            'X-License-Key': CONF.LICENSE_KEY,
                            'X-Device-Id': getDeviceId()
                        }
                    });

                    if (!res.ok) {
                        const j = await res.json().catch(() => ({}));
                        throw new Error(j.error || `Error ${res.status}`);
                    }

                    const { url } = await res.json();
                    if (!url) throw new Error('No stream URL returned');

                    // Set src directly — browser streams audio natively from Google.
                    // Zero Vercel bandwidth for the actual audio bytes.
                    previewPlayer.src = url;
                    previewPlayer.volume = 1.0;

                    previewPlayer.onerror = () => {
                        previewStatus.textContent = 'Error: File not accessible';
                        playPreviewBtn.disabled = false;
                    };

                    await previewPlayer.play();
                    previewStatus.textContent = 'Playing';
                    playPreviewBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
                    playPreviewBtn.disabled = false;
                    logEvent('preview', f.name);

                } catch (err) {
                    previewStatus.textContent = 'Error: ' + err.message;
                    playPreviewBtn.disabled = false;
                    console.error('Preview failed', err);
                }
            };
    } else {
        audioPreview.style.display = 'none';
        if (previewPlayer) previewPlayer.pause();
    }
}

/**
 * QUEUE & DOWNLOAD ENGINE
 */
function addToQueue(fileList) {
    fileList.forEach(f => {
        downloadQueue.push({
            id: f.id,
            name: f.name,
            thumbnailLink: f.thumbnailLink || '',
            status: 'pending',
            progress: 0,
            timestamp: Date.now()
        });
    });
    renderQueuePanel();
    if (!isProcessingQueue) processNextInQueue();
}

function processNextInQueue() {
    const next = downloadQueue.find(i => i.status === 'pending');
    if (!next) {
        isProcessingQueue = false;
        renderQueuePanel();
        return;
    }
    isProcessingQueue = true;
    runDownload(next);
}

async function runDownload(item) {
    item.status = 'downloading';
    logEvent('download', item.name);
    renderQueuePanel();
    if (currentFolderId === 'queue') showDownloads();

    const safeName = item.name.replace(/[<>:"/\\|?*]/g, '_');
    const dest = path.join(activeDownloadPath, safeName);

    // SMART LOGIC: Check if file already exists locally and is not empty
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        console.log(`📦 File exists locally: ${safeName}. Skipping download.`);
        item.status = 'importing';
        item.progress = 100;
        renderQueuePanel();

        // Import directly
        importIntoAE(dest, item.name);

        item.status = 'done';
        renderQueuePanel();
        processNextInQueue(); // No delay — start next file immediately
        return;
    }

    let token;
    try { token = await Auth.getFreshToken(); } catch (e) { token = Auth.getToken(); }

    // Local Mode: download directly from Google Drive API with user's OAuth token
    if (localStorage.getItem('dp_local_mode') === 'true') {
        const directUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`;
        https.get(directUrl, {
            agent: httpsAgent,
            headers: { 'Authorization': `Bearer ${token}` }
        }, (res) => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
                handleDirectDownload(res.headers.location, null);
                return;
            }
            if (res.statusCode !== 200) {
                item.status = 'failed';
                item.error = `Google Error ${res.statusCode}`;
                processNextInQueue();
                return;
            }
            if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch (e) {} }
            const total = parseInt(res.headers['content-length'] || 0);
            let current = 0;
            const outStream = fs.createWriteStream(dest);
            res.on('data', (chunk) => {
                current += chunk.length;
                if (total > 0) {
                    item.progress = Math.round((current / total) * 100);
                    scheduleRenderQueue();
                }
            });
            res.pipe(outStream);
            outStream.on('close', () => {
                item.status = 'importing';
                item.progress = 100;
                renderQueuePanel();
                try { importIntoAE(dest, item.name); item.status = 'done'; } catch (e) { item.status = 'failed'; }
                saveQueueHistory();
                renderQueuePanel();
                processNextInQueue();
            });
        }).on('error', () => {
            item.status = 'failed';
            item.error = 'Local Download Error';
            processNextInQueue();
        });
        return;
    }

    const url = `${CONF.PROXY_DOWNLOAD_URL}?fileId=${encodeURIComponent(item.id)}`;

    // Hybrid Handshake: Handles 302 Redirect (Fast) or 200 OK (JSON Fallback)
    // Use keepAlive agent to reuse existing TCP/TLS connection — saves ~200ms handshake
    https.get(url, {
        agent: httpsAgent,
        headers: {
            'Authorization': `Bearer ${token}`,
            'X-Internal-Key': CONF.INTERNAL_KEY,
            'X-License-Key': CONF.LICENSE_KEY,
            'X-Device-Id': getDeviceId()
        }
    }, (res) => {
        // --- CASE 1: Redirects (301, 302, 307, 308) ---
        if ([301, 302, 307, 308].includes(res.statusCode)) {
            if (res.headers.location) {
                handleDirectDownload(res.headers.location, res.headers['x-usage']);
            } else {
                item.status = 'failed';
                item.error = `Bad Redirect ${res.statusCode}`;
                processNextInQueue();
            }
        }
        // --- CASE 2: 200 OK (Might be JSON with a URL, or an Error) ---
        else {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    if (res.statusCode === 200 && parsed.downloadUrl) {
                        handleDirectDownload(parsed.downloadUrl, parsed.usage ? JSON.stringify(parsed.usage) : null);
                    } else {
                        const errMsg = parsed.error || `Error ${res.statusCode}`;
                        setStatus(errMsg, 'var(--error)');
                        if (parsed.usage) updateUsageTracker(parsed.usage);
                        item.status = 'failed';
                        item.error = (parsed.error && parsed.error !== 'Server error') ? parsed.error : `Server ${res.statusCode}`;
                        processNextInQueue();
                    }
                } catch (e) {
                    // Only fallback if status is 200 (server returned binary bits instead of JSON)
                    if (res.statusCode === 200) {
                        console.log("ℹ️ Server returned raw binary data. Using pipe fallback.");
                        handleLegacyPipeDownload(url, token);
                    } else {
                        item.status = 'failed';
                        item.error = `HTTP ${res.statusCode}`;
                        processNextInQueue();
                    }
                }
            });
        }
    }).on('error', (err) => {
        item.status = 'failed';
        item.error = "Network Error";
        setStatus(err.message, 'var(--error)');
        processNextInQueue();
    });

    // Fallback for old servers (or misconfigured Vercel)
    function handleLegacyPipeDownload(legacyUrl, legacyToken) {
        https.get(legacyUrl, {
            headers: {
                'Authorization': `Bearer ${legacyToken}`,
                'X-Internal-Key': CONF.INTERNAL_KEY,
                'X-License-Key': CONF.LICENSE_KEY,
                'X-Device-Id': getDeviceId()
            }
        }, (lRes) => {
            if (lRes.statusCode !== 200) {
                item.status = 'failed';
                item.error = "Server Error (Legacy)";
                processNextInQueue();
                return;
            }

            const total = parseInt(lRes.headers['content-length'] || 0);
            let current = 0;
            const lOutStream = fs.createWriteStream(dest);

            lRes.on('data', chunk => {
                current += chunk.length;
                if (total > 0) {
                    item.progress = Math.round((current / total) * 100);
                    scheduleRenderQueue(); // throttled — one repaint per animation frame
                }
            });

            lRes.pipe(lOutStream);
            lOutStream.on('finish', () => {
                lOutStream.close();
                item.status = 'importing';
                renderQueuePanel();
                importIntoAE(dest, item.name);
                item.status = 'done';
                saveQueueHistory();
                processNextInQueue();
            });
        }).on('error', () => {
            item.status = 'failed';
            item.error = "Pipe Error";
            processNextInQueue();
        });
    }

    // Helper to perform the actual binary bit-pull from Google with redirect following
    function handleDirectDownload(gUrl, usageJson) {
        if (usageJson) {
            try { updateUsageTracker(JSON.parse(usageJson)); } catch (e) { }
        }

        const downloadWithRedirect = (currentUrl) => {
            https.get(currentUrl, (gRes) => {
                // Handle Redirects (Google often redirects to storage domains)
                if ([301, 302, 303, 307, 308].includes(gRes.statusCode) && gRes.headers.location) {
                    return downloadWithRedirect(gRes.headers.location);
                }

                const contentType = gRes.headers['content-type'] || '';
                if (contentType.includes('text/html')) {
                    item.status = 'failed';
                    item.error = "Virus Scan / Large File";
                    setStatus("Google Warning: File might be too large or virus-protected", "var(--error)");
                    processNextInQueue();
                    return;
                }

                const total = parseInt(gRes.headers['content-length'] || 0);
                let current = 0;

                if (gRes.statusCode !== 200) {
                    item.status = 'failed';
                    item.error = gRes.statusCode === 403 ? "Private File (Access Denied)" : `Google Error ${gRes.statusCode}`;
                    renderQueuePanel();
                    processNextInQueue();
                    return;
                }

                // Ensure file is deleted before fresh download to avoid corruption
                if (fs.existsSync(dest)) {
                    try { fs.unlinkSync(dest); } catch (e) { }
                }

                const outStream = fs.createWriteStream(dest);

                gRes.on('data', (chunk) => {
                    current += chunk.length;
                    if (total > 0) {
                        item.progress = Math.round((current / total) * 100);
                        scheduleRenderQueue(); // throttled — one repaint per animation frame
                    }
                });

                gRes.pipe(outStream);

                outStream.on('error', (err) => {
                    console.error("OutStream error:", err);
                    item.status = 'failed';
                    item.error = err.code === 'EBUSY' ? "File Busy (Close in AE)" : "Write Error";
                    if (err.code === 'EBUSY') setStatus(item.error, "var(--error)");
                    processNextInQueue();
                });

                outStream.on('close', () => {
                    // Verify file integrity
                    const stats = fs.existsSync(dest) ? fs.statSync(dest) : null;
                    const isComplete = !total || stats.size >= total; // Use >= to handle padding cases if any

                    if (stats && stats.size > 0 && isComplete) {
                        item.status = 'importing';
                        item.progress = 100;
                        renderQueuePanel();

                        try {
                            importIntoAE(dest, item.name);
                            item.status = 'done';
                        } catch (e) {
                            item.status = 'failed';
                            item.error = "Import logic error";
                        }

                        saveQueueHistory();
                        renderQueuePanel();
                        if (currentFolderId === 'queue') showDownloads();
                        processNextInQueue();
                    } else {
                        item.status = 'failed';
                        item.error = stats ? (isComplete ? "Empty File" : "Incomplete Download") : "File not found";
                        setStatus(item.error, 'var(--error)');
                        processNextInQueue();
                    }
                });
            }).on('error', (err) => {
                console.error("HTTPS Download error:", err);
                item.status = 'failed';
                item.error = "Download Stream Interrupted";
                processNextInQueue();
            });
        };

        downloadWithRedirect(gUrl);
    }
}

function renderQueuePanel() {
    const total = downloadQueue.length;
    const active = downloadQueue.filter(i => ['pending', 'downloading', 'importing'].includes(i.status)).length;
    const doneCount = downloadQueue.filter(i => i.status === 'done').length;
    const failedCount = downloadQueue.filter(i => i.status === 'failed').length;

    if (total === 0) {
        queuePanel.classList.add('hiding');
        setTimeout(() => {
            queuePanel.style.display = 'none';
            queuePanel.classList.remove('hiding');
        }, 260);
        return;
    }

    queuePanel.style.display = 'block';
    queuePanel.classList.remove('hiding');

    // ── Header: icon state ──
    const iconWrap  = document.getElementById('queueIconWrap');
    const titleEl   = document.getElementById('queueTitle');
    const subEl     = document.getElementById('queueSubtitle');
    const actionsEl = document.getElementById('queueHeaderActions');

    if (iconWrap) {
        if (active > 0) {
            iconWrap.style.background = 'linear-gradient(135deg, rgba(66,133,244,0.25), rgba(0,242,254,0.1))';
            iconWrap.style.borderColor = 'rgba(66,133,244,0.25)';
            iconWrap.style.color = '#4facfe';
            iconWrap.classList.remove('done');
            iconWrap.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="animation:downloadPulse 1.4s ease-in-out infinite;">
                <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
            </svg>`;
        } else if (failedCount > 0) {
            iconWrap.style.background = 'rgba(234,67,53,0.15)';
            iconWrap.style.borderColor = 'rgba(234,67,53,0.3)';
            iconWrap.style.color = '#ea4335';
            iconWrap.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
            </svg>`;
        } else {
            iconWrap.style.background = 'rgba(52,168,83,0.15)';
            iconWrap.style.borderColor = 'rgba(52,168,83,0.3)';
            iconWrap.style.color = '#34a853';
            iconWrap.classList.add('done');
            iconWrap.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/>
            </svg>`;
        }
    }

    if (titleEl) {
        titleEl.textContent = active > 0
            ? `Downloading... (${doneCount + 1}/${total})`
            : failedCount > 0 ? `${failedCount} Failed` : 'All Done!';
    }

    if (subEl) {
        const parts = [];
        if (doneCount > 0) parts.push(`${doneCount} imported`);
        if (failedCount > 0) parts.push(`${failedCount} failed`);
        if (active > 0) parts.push(`${active} in progress`);
        subEl.textContent = parts.join(' · ') || `${total} file${total > 1 ? 's' : ''}`;
    }

    if (actionsEl) {
        if (active > 0) {
            actionsEl.innerHTML = `<button onclick="clearQueue()" class="cancel-all-btn">Cancel</button>`;
        } else if (failedCount > 0) {
            actionsEl.innerHTML = `
                <button onclick="retryFailed()" class="cancel-all-btn retry">Retry</button>
                <button onclick="clearQueue()" class="cancel-all-btn">Clear</button>`;
        } else {
            actionsEl.innerHTML = `<button onclick="clearQueue()" class="cancel-all-btn">Dismiss</button>`;
        }
    }

    // ── Global progress bar (inside overlay) ──
    const globalFill = document.getElementById('queueGlobalFill');
    if (globalFill) {
        const avg = total > 0 ? downloadQueue.reduce((acc, i) => acc + i.progress, 0) / total : 0;
        globalFill.style.width = avg + '%';
    }

    // Breadcrumb progress bar
    const fill = document.getElementById('globalProgressFill');
    const wrap = document.getElementById('progressWrap');
    const pct  = document.getElementById('progressPct');
    if (fill && wrap && pct) {
        if (active > 0) {
            wrap.style.display = 'flex';
            const avg2 = downloadQueue.reduce((acc, i) => acc + i.progress, 0) / total;
            fill.style.width = avg2 + '%';
            pct.textContent = Math.round(avg2) + '%';
        } else {
            setTimeout(() => { if (active === 0) wrap.style.display = 'none'; }, 3000);
        }
    }

    // ── File type emoji ──
    function fileIcon(name) {
        const ext = (name || '').split('.').pop().toLowerCase();
        if (['mp4','mov','avi','mkv','webm'].includes(ext)) return '🎬';
        if (['mp3','wav','aac','flac','ogg'].includes(ext)) return '🎵';
        if (['jpg','jpeg','png','gif','webp','svg','bmp'].includes(ext)) return '🖼️';
        if (['pdf'].includes(ext)) return '📄';
        if (['zip','rar','7z'].includes(ext)) return '📦';
        if (['aep','aet'].includes(ext)) return '🎞️';
        return '📁';
    }

    // ── Render file rows — in-place updates to avoid flicker ──
    // Remove stale nodes first
    Array.from(queueListEl.querySelectorAll('[data-qid]')).forEach(el => {
        if (!downloadQueue.find(i => i.id === el.getAttribute('data-qid'))) el.remove();
    });

    downloadQueue.forEach(i => {
        const pct      = i.progress || (i.status === 'done' ? 100 : 0);
        const barClass = i.status === 'done'    ? 'done'
                       : i.status === 'failed'  ? 'failed'
                       : ['downloading','importing'].includes(i.status) ? 'active' : '';
        const chipLabel = i.status === 'importing'   ? 'import'
                        : i.status === 'downloading' ? `${i.progress}%`
                        : i.status;

        const existing = queueListEl.querySelector(`[data-qid="${i.id}"]`);

        if (existing) {
            // ── Hot-path: only touch what changed — no DOM recreation ──
            const bg   = existing.querySelector('.queue-progress-bg');
            const bar  = existing.querySelector('.queue-item-bar');
            const chip = existing.querySelector('.queue-status-chip');
            if (bg)   bg.style.width = pct + '%';
            if (bar)  { bar.style.width = pct + '%'; bar.className = `queue-item-bar ${barClass}`; }
            if (chip) { chip.textContent = chipLabel; chip.className = `queue-status-chip ${i.status}`; }
        } else {
            // ── Cold-path: new item — build and append ──
            const el = document.createElement('div');
            el.className = 'queue-item';
            el.setAttribute('data-qid', i.id);
            el.innerHTML = `
                <div class="queue-progress-bg" style="width:${pct}%"></div>
                <div class="queue-item-icon">${fileIcon(i.name)}</div>
                <div class="queue-item-body">
                    <div class="queue-item-name">${i.name}</div>
                    <div class="queue-item-bar-wrap">
                        <div class="queue-item-bar ${barClass}" style="width:${pct}%"></div>
                    </div>
                    ${i.status === 'failed' && i.error ? `<div class="queue-item-error">${i.error}</div>` : ''}
                </div>
                <div class="queue-status-chip ${i.status}">${chipLabel}</div>`;
            queueListEl.appendChild(el);
        }
    });
}

window.clearQueue = function () {
    downloadQueue = [];
    renderQueuePanel();
};

window.retryFailed = function () {
    let retriedCount = 0;
    downloadQueue.forEach(i => {
        if (i.status === 'failed') {
            i.status = 'pending';
            i.progress = 0;
            i.error = null;
            retriedCount++;
        }
    });

    if (retriedCount > 0) {
        if (!isProcessingQueue) processNextInQueue();
        renderQueuePanel();
    }
};

/**
 * UTILS
 */
function setStatus(msg, color = '') {
    statusMsg.textContent = msg;
    statusMsg.style.color = color || 'var(--text-dim)';
}

// SAFE PREFETCH: Only fires after 600ms intentional hover. Won't hammer low-end PCs.
let prefetchTimeout = null;
function setupPrefetch(card, f, isFolder) {
    if (!isFolder) return;
    card.onmouseenter = () => {
        prefetchTimeout = setTimeout(() => {
            // Only prefetch if the tab is visible and the folder isn't already cached
            if (!document.hidden && !FolderCache.get(f.id)) {
                apiGet('/browse', { folderId: f.id }).then(data => {
                    FolderCache.set(f.id, data.files || []);
                }).catch(() => { });
            }
        }, 600); // 600ms — intentional hover only, accidental passes ignored
    };
    card.onmouseleave = () => clearTimeout(prefetchTimeout);
}

// warmSubfolders DISABLED — was causing up to 10 simultaneous background requests
// on every folder open, creating memory pressure + AE crashes on low-end PCs.
// Cache is now populated lazily: on 600ms hover or on actual navigate.
function warmSubfolders(list) {
    // Intentionally empty — safe no-op.
    // Do NOT re-enable this without a strict concurrency limiter.
}

function updateImportBtn() {
    const btn = document.getElementById('importBtn');
    const label = document.getElementById('importBtnLabel');
    btn.disabled = selectedFiles.length === 0;

    if (selectedFiles.length > 1) {
        label.textContent = `Import ${selectedFiles.length} Assets`;
    } else {
        label.textContent = 'Import Asset';
    }
}

function updateMainStar() {
    if (!mainStarBtn) return;
    const hide = ['favs', 'recent', 'search'].includes(currentFolderId);
    mainStarBtn.style.display = hide ? 'none' : 'flex';

    const isFav = Favs.isFav(currentFolderId);
    mainStarBtn.classList.toggle('active', isFav);

    mainStarBtn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
        </svg>
    `;

    mainStarBtn.onclick = () => {
        if (!currentFolderMeta) return;
        const active = Favs.toggle(currentFolderMeta);
        updateMainStar(); // Rerender
    };
}

function extractId(url) {
    if (!url) return null;
    if (url.includes('drive.google.com/drive/u/') || url.includes('drive.google.com/drive/my-drive')) {
        // If it's the main drive URL, return root
        if (url.endsWith('my-drive') || url.includes('/u/0/my-drive')) return 'root';
    }

    // 1. Folders: /folders/[ID]
    if (url.includes('/folders/')) {
        const parts = url.split('/folders/')[1].split('?')[0].split('/')[0];
        if (parts.length > 10) return parts;
    }

    // 2. Files: /d/[ID]/
    if (url.includes('/d/')) {
        const parts = url.split('/d/')[1].split('?')[0].split('/')[0];
        if (parts.length > 10) return parts;
    }

    // 3. Raw Match for 33-char Google IDs
    const m1 = url.match(/[-\w]{33,}/);
    if (m1) return m1[0];

    // 4. Shorter IDs match (28+)
    const m2 = url.match(/[-\w]{25,}/);
    return m2 ? m2[0] : null;
}

function importIntoAE(filePath, fileName) {
    const cs = new CSInterface();
    const isFFX = fileName.toLowerCase().endsWith('.ffx');
    const jsonPath = JSON.stringify(filePath.replace(/\\/g, '/'));

    if (isFFX) {
        showCustomModal(
            "Preset Detected (.ffx)",
            `Would you like to <b>Apply</b> this preset to the selected layer, or just <b>Save</b> it to your User Presets folder?`,
            () => {
                // Confirm callback (Apply)
                cs.evalScript(`dpApplyPreset(${jsonPath})`, (res) => {
                    if (res.startsWith('ok')) {
                        setStatus(`Applied Preset: ${fileName}`, 'var(--success)');
                    } else {
                        const reason = res.split(':').slice(1).join(':') || 'Unknown Error';
                        setStatus(`Error applying: ${reason}`, 'var(--error)');
                    }
                });
            },
            "Apply Now",
            "Just Save",
            async () => {
                cs.evalScript('app.version', async (ver) => {
                    try {
                        const majorVer = ver.split('x')[0] || "2025";
                        const result = await savePresetNode(filePath, fileName, majorVer);

                        if (result.success) {
                            setStatus(`Saved to User Presets: ${fileName}`, 'var(--success)');
                            cs.evalScript('app.refreshPresetList()');
                        } else if (result.blocked) {
                            showCustomModal(
                                "Windows Blocked Access",
                                `Security settings blocked saving to presets. <b>${fileName}</b> is in your Downloads.<br><br><i>${filePath}</i>`,
                                () => {
                                    if (os.platform() === 'win32') {
                                        require('child_process').exec(`explorer.exe /select,"${filePath.replace(/\//g, '\\')}"`);
                                    }
                                },
                                "Show in Folder", "Dismiss"
                            );
                            setStatus("Save blocked by security", "var(--warning)");
                        } else {
                            setStatus(`Save Error: ${result.error}`, 'var(--error)');
                        }
                    } catch (err) {
                        setStatus(`Error saving: ${err.message}`, 'var(--error)');
                        console.error(err);
                    }
                });
            }
        );
        return;
    }

    // Standard Asset Import (Images, Videos, Audio)
    setTimeout(() => {
        cs.evalScript(`dpImportFile(${jsonPath})`, (res) => {
            if (res.startsWith('ok')) {
                setStatus(`Imported: ${fileName}`, 'var(--success)');
            } else {
                console.error("AE Import Detail:", res);
                const reason = res.split(':').slice(1).join(':').trim() || 'Unknown';
                setStatus(`Import Failed: ${reason}`, 'var(--error)');
            }
        });
    }, 200);
}

function showCustomModal(title, body, onConfirm, confirmText = "Confirm", cancelText = "Cancel", onCancel = null) {
    const modal = document.getElementById('customModal');
    const mTitle = document.getElementById('modalTitle');
    const mBody = document.getElementById('modalBody');
    const btnCancel = document.getElementById('modalCancel');
    const btnConfirm = document.getElementById('modalConfirm');

    mTitle.textContent = title;
    mBody.innerHTML = body; // Changed to innerHTML to support <b> tags
    btnConfirm.textContent = confirmText;
    btnCancel.textContent = cancelText;
    modal.style.display = 'flex';

    btnConfirm.onclick = () => {
        modal.style.display = 'none';
        if (onConfirm) onConfirm();
    };

    btnCancel.onclick = () => {
        modal.style.display = 'none';
        if (onCancel) onCancel();
    };
}

/**
 * Robust Preset Saving using Node.js (Bypasses AE ExtendScript Permissions)
 */
async function savePresetNode(srcPath, fileName, currentVersion) {
    const fs = nodeRequire('fs');
    const fsp = fs.promises;
    const home = os.homedir();

    // Non-blocking path resolution
    let docs = path.join(home, 'Documents');
    if (!fs.existsSync(docs)) docs = path.join(home, 'My Documents');

    const adobeBase = path.join(docs, 'Adobe');
    if (!fs.existsSync(adobeBase)) return { success: false, error: "Adobe folder not found." };

    try {
        let folders;
        try {
            folders = await fsp.readdir(adobeBase);
        } catch (e) {
            if (e.code === 'EPERM' || e.code === 'EACCES') return { success: false, blocked: true };
            throw e;
        }

        // Filter for After Effects folder matching our major version (e.g., 2024)
        // Or take the latest one as fallback
        const aeFolders = folders.filter(f => f.startsWith('After Effects')).sort().reverse();
        if (aeFolders.length === 0) return { success: false, error: "AE folder not found." };

        let match = aeFolders.find(f => f.includes(currentVersion)) || aeFolders[0];
        const aePath = path.join(adobeBase, match, 'User Presets', 'DrivePull');

        // Step 2: Create Directory (Non-blocking)
        try {
            await fsp.mkdir(aePath, { recursive: true });
        } catch (e) {
            if (e.code === 'EPERM' || e.code === 'EACCES') return { success: false, blocked: true };
            throw e;
        }

        // Step 3: Copy File (Non-blocking)
        const destPath = path.join(aePath, fileName);
        try {
            await fsp.copyFile(srcPath, destPath);
        } catch (e) {
            if (e.code === 'EPERM' || e.code === 'EACCES') return { success: false, blocked: true };
            throw e;
        }

        return { success: true };
    } catch (e) {
        console.error("SaveNode Final Error:", e);
        return { success: false, error: e.message };
    }
}

// BOOT
initApp();
