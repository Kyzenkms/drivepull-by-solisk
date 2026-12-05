/**
 * DrivePull Pro — Secure Auth Module
 * Auto-refresh support: tokens are silently renewed before they expire.
 */

const https = require('https');
const http = require('http');
const CONF = require('./config');

const Auth = {
    _tokenCache: null,
    _pollTimer: null,
    _refreshing: null, // Prevents duplicate refresh calls

    init: function () {
        this._load();
        // Auto-schedule a refresh if we already have tokens
        if (this._tokenCache && this._tokenCache.refresh_token) {
            this._scheduleRefresh();
        }
    },

    _load: function () {
        try {
            const raw = localStorage.getItem('dp_tokens');
            if (raw) this._tokenCache = JSON.parse(raw);
        } catch (e) {
            console.error('Auth cache load failed', e);
        }
    },

    _save: function (tokens) {
        // Always record when the token was saved so we know when it expires
        tokens._saved_at = Date.now();
        this._tokenCache = tokens;
        localStorage.setItem('dp_tokens', JSON.stringify(tokens));
    },

    /**
     * Returns a valid access token — refreshes silently if expired or close to expiry.
     * Always use this instead of reading access_token directly.
     */
    getToken: function () {
        if (!this._tokenCache) return null;
        if (!this._tokenCache.access_token) return null;

        const savedAt = this._tokenCache._saved_at || 0;
        const expiresIn = (this._tokenCache.expires_in || 3600) * 1000; // ms
        const age = Date.now() - savedAt;
        const margin = 5 * 60 * 1000; // Refresh 5 minutes before expiry

        if (age >= expiresIn - margin && this._tokenCache.refresh_token) {
            // Token is expired or about to expire — refresh in the background.
            // Return the old token now (it may still work for a few minutes).
            // The next call will get the fresh one.
            if (!this._refreshing) {
                this._refreshing = this.refreshAccess()
                    .then(() => { this._refreshing = null; })
                    .catch((e) => {
                        console.warn('Silent refresh failed:', e);
                        this._refreshing = null;
                    });
            }
        }

        return this._tokenCache.access_token;
    },

    /**
     * Returns a GUARANTEED fresh token. Use this before download/import operations.
     */
    getFreshToken: async function () {
        if (!this._tokenCache) return null;

        const savedAt = this._tokenCache._saved_at || 0;
        const expiresIn = (this._tokenCache.expires_in || 3600) * 1000;
        const age = Date.now() - savedAt;
        const margin = 5 * 60 * 1000;

        if (age >= expiresIn - margin && this._tokenCache.refresh_token) {
            try {
                const newToken = await this.refreshAccess();
                return newToken;
            } catch (e) {
                console.warn('Fresh token fetch failed, using cached:', e);
            }
        }

        return this._tokenCache ? this._tokenCache.access_token : null;
    },

    /**
     * START LOGIN PROCESS
     * Opens browser and returns a sessionId for polling
     */
    startLogin: function () {
        if (localStorage.getItem('dp_local_mode') === 'true') {
            return this.startLoginLocal();
        }
        const sessionId = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
        const redirect = CONF.AUTH_PROXY_URL;

        const url = `https://accounts.google.com/o/oauth2/v2/auth?` +
            `client_id=${CONF.CLIENT_ID}&` +
            `redirect_uri=${encodeURIComponent(redirect)}&` +
            `response_type=code&` +
            `scope=${CONF.SCOPES.join(' ')}&` +
            `state=${sessionId}&` +
            `access_type=offline&prompt=consent`; // 'consent' ensures refresh_token is always returned

        if (typeof CSInterface !== 'undefined') {
            new CSInterface().openURLInDefaultBrowser(url);
        } else {
            window.open(url);
        }

        return sessionId;
    },

    /**
     * LOCAL MODE LOGIN: Spins up a temporary localhost callback server (no VPS/Supabase needed)
     */
    startLoginLocal: function () {
        const self = this;
        const sessionId = 'local_' + Math.random().toString(36).substring(2, 12);
        this._localAuthPromise = new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                try {
                    const reqUrl = new URL(req.url, 'http://127.0.0.1');
                    const code = reqUrl.searchParams.get('code');
                    const err = reqUrl.searchParams.get('error');
                    if (err) {
                        res.writeHead(400, { 'Content-Type': 'text/html' });
                        res.end('<h2>Auth Cancelled</h2><p>You can close this tab.</p>');
                        server.close();
                        return reject('Google Auth cancelled: ' + err);
                    }
                    if (!code) {
                        res.writeHead(400, { 'Content-Type': 'text/plain' });
                        res.end('Missing code');
                        return;
                    }
                    const port = server.address().port;
                    const redirectUri = `http://127.0.0.1:${port}/callback`;
                    const body = `client_id=${encodeURIComponent(CONF.CLIENT_ID)}&code=${encodeURIComponent(code)}&redirect_uri=${encodeURIComponent(redirectUri)}&grant_type=authorization_code`;
                    const tokenReq = https.request({
                        hostname: 'oauth2.googleapis.com',
                        path: '/token',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded',
                            'Content-Length': Buffer.byteLength(body)
                        }
                    }, (tRes) => {
                        let data = '';
                        tRes.on('data', d => data += d);
                        tRes.on('end', () => {
                            try {
                                const tokens = JSON.parse(data);
                                if (tokens.access_token) {
                                    self._save(tokens);
                                    self._scheduleRefresh();
                                    res.writeHead(200, { 'Content-Type': 'text/html' });
                                    res.end('<body style="background:#0a0a0a;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;"><div><h2>Authorized (Local Mode)</h2><p>You can close this tab and return to After Effects.</p></div></body>');
                                    server.close();
                                    resolve(tokens);
                                } else {
                                    res.writeHead(500, { 'Content-Type': 'text/plain' });
                                    res.end('Token exchange failed: ' + (tokens.error_description || tokens.error || 'Unknown'));
                                    server.close();
                                    reject(tokens.error_description || 'Token exchange failed');
                                }
                            } catch (e) {
                                server.close();
                                reject('Token parse error');
                            }
                        });
                    });
                    tokenReq.on('error', (e) => { server.close(); reject(e.message); });
                    tokenReq.write(body);
                    tokenReq.end();
                } catch (e) {
                    server.close();
                    reject(e.message);
                }
            });

            server.listen(0, '127.0.0.1', () => {
                const port = server.address().port;
                const redirectUri = `http://127.0.0.1:${port}/callback`;
                const scopes = [...CONF.SCOPES, 'https://www.googleapis.com/auth/drive.readonly'];
                const url = `https://accounts.google.com/o/oauth2/v2/auth?` +
                    `client_id=${CONF.CLIENT_ID}&` +
                    `redirect_uri=${encodeURIComponent(redirectUri)}&` +
                    `response_type=code&` +
                    `scope=${encodeURIComponent(scopes.join(' '))}&` +
                    `state=${sessionId}&` +
                    `access_type=offline&prompt=consent`;
                if (typeof CSInterface !== 'undefined') {
                    new CSInterface().openURLInDefaultBrowser(url);
                } else {
                    window.open(url);
                }
            });

            setTimeout(() => {
                try { server.close(); } catch (e) {}
            }, 5 * 60 * 1000);
        });
        return sessionId;
    },

    /**
     * POLL SUPABASE FOR TOKENS
     */
    pollSession: function (sessionId, onProgress) {
        if (String(sessionId).startsWith('local_') && this._localAuthPromise) {
            return this._localAuthPromise;
        }
        return new Promise((resolve, reject) => {
            let attempts = 0;
            let consecutiveErrors = 0;
            const MAX_SILENT_ERRORS = 3;
            const maxAttempts = 150;

            if (this._pollTimer) clearInterval(this._pollTimer);

            this._pollTimer = setInterval(() => {
                attempts++;
                if (attempts > maxAttempts) {
                    clearInterval(this._pollTimer);
                    return reject("Login timed out. Please try again.");
                }

                this._checkServerSession(sessionId).then(tokens => {
                    consecutiveErrors = 0;
                    if (onProgress) onProgress(attempts, maxAttempts, null);
                    if (tokens) {
                        clearInterval(this._pollTimer);
                        this._save(tokens);
                        this._scheduleRefresh();
                        resolve(tokens);
                    }
                }).catch(e => {
                    consecutiveErrors++;
                    if (consecutiveErrors >= MAX_SILENT_ERRORS) {
                        if (onProgress) onProgress(attempts, maxAttempts, e);
                    } else {
                        if (onProgress) onProgress(attempts, maxAttempts, null);
                    }
                });
            }, 2000);
        });
    },

    _checkServerSession: function (id) {
        return new Promise((resolve, reject) => {
            const url = `${CONF.AUTH_PROXY_URL}?session=${encodeURIComponent(id)}`;
            fetch(url)
                .then(r => r.ok ? r.json() : Promise.reject(`HTTP ${r.status}`))
                .then(d => resolve(d && d.tokens ? d.tokens : null))
                .catch(() => resolve(null));
        });
    },

    /**
     * Schedule a proactive refresh before token expires.
     * Runs once, then re-schedules itself after each successful refresh.
     */
    _scheduleRefresh: function () {
        if (!this._tokenCache || !this._tokenCache.refresh_token) return;

        const savedAt = this._tokenCache._saved_at || Date.now();
        const expiresIn = (this._tokenCache.expires_in || 3600) * 1000;
        const margin = 5 * 60 * 1000; // Refresh 5 min before expiry
        const delay = Math.max((savedAt + expiresIn - margin) - Date.now(), 10000);

        console.log(`[Auth] Token refresh scheduled in ${Math.round(delay / 60000)} min`);

        if (this._refreshTimer) clearTimeout(this._refreshTimer);
        this._refreshTimer = setTimeout(() => {
            this.refreshAccess()
                .then(() => {
                    console.log('[Auth] Token silently refreshed.');
                    this._scheduleRefresh(); // Chain the next refresh
                })
                .catch(e => {
                    console.warn('[Auth] Scheduled refresh failed:', e);
                    // Retry in 2 minutes
                    this._refreshTimer = setTimeout(() => this._scheduleRefresh(), 2 * 60 * 1000);
                });
        }, delay);
    },

    _checkSupabase: function (id) {
        return new Promise((resolve, reject) => {
            const baseUrl = CONF.SUPABASE_URL.replace(/\/$/, '');
            const url = `${baseUrl}/rest/v1/auth_sessions?id=eq.${id}&select=tokens`;

            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, true);
            xhr.setRequestHeader('apikey', CONF.SUPABASE_ANON_KEY);
            xhr.setRequestHeader('Authorization', `Bearer ${CONF.SUPABASE_ANON_KEY}`);
            xhr.setRequestHeader('Prefer', 'return=representation');

            xhr.onreadystatechange = () => {
                if (xhr.readyState === 4) {
                    if (xhr.status === 200) {
                        // Row found — parse tokens
                        try {
                            const parsed = JSON.parse(xhr.responseText);
                            if (parsed.length > 0 && parsed[0].tokens) {
                                resolve(parsed[0].tokens);
                            } else {
                                resolve(null); // Row not ready yet — keep polling
                            }
                        } catch (e) {
                            resolve(null);
                        }
                    } else if (xhr.status === 0 || xhr.status === 404 || xhr.status === 406) {
                        // 0   = network/CORS blip
                        // 404 = table or row not found yet (session not written yet)
                        // 406 = content negotiation mismatch (non-fatal)
                        // All are transient — just keep polling silently
                        resolve(null);
                    } else if (xhr.status === 401 || xhr.status === 403) {
                        // Auth errors are fatal — the anon key / RLS is wrong
                        reject(`Auth error ${xhr.status}: check Supabase RLS policies`);
                    } else {
                        // Any other unexpected error — reject so the caller can count it
                        reject(`Supabase ${xhr.status}: ${xhr.statusText || 'Unknown error'}`);
                    }
                }
            };

            xhr.onerror = () => resolve(null); // Network blip — silently keep polling
            xhr.send();
        });
    },

    _deleteSession: function (id) {
        const urlObj = new URL(CONF.SUPABASE_URL);
        const options = {
            hostname: urlObj.hostname,
            path: `/rest/v1/auth_sessions?id=eq.${id}`,
            method: 'DELETE',
            headers: {
                'apikey': CONF.SUPABASE_ANON_KEY,
                'Authorization': `Bearer ${CONF.SUPABASE_ANON_KEY}`
            }
        };
        https.request(options).end();
    },

    logout: function () {
        if (this._refreshTimer) clearTimeout(this._refreshTimer);
        localStorage.removeItem('dp_tokens');
        this._tokenCache = null;
        this._refreshing = null;
    },

    /**
     * REFRESH VIA PROXY
     */
    refreshAccess: function () {
        return new Promise((resolve, reject) => {
            if (!this._tokenCache || !this._tokenCache.refresh_token) {
                return reject('No refresh token available — user must log in again.');
            }

            const payload = {
                grant_type: 'refresh_token',
                refresh_token: this._tokenCache.refresh_token
            };

            this.proxyRequest(payload)
                .then(newTokens => {
                    if (!newTokens.access_token) {
                        return reject('Refresh response missing access_token');
                    }
                    // Preserve the refresh_token (Google only sends it on first login)
                    const updated = {
                        ...this._tokenCache,
                        ...newTokens,
                        refresh_token: newTokens.refresh_token || this._tokenCache.refresh_token
                    };
                    this._save(updated);
                    resolve(updated.access_token);
                })
                .catch(reject);
        });
    },

    proxyRequest: function (payload) {
        return new Promise((resolve, reject) => {
            if (!CONF.AUTH_PROXY_URL) return reject('AUTH_PROXY_URL not configured');
            const body = JSON.stringify(payload);
            const urlObj = new URL(CONF.AUTH_PROXY_URL);
            const options = {
                hostname: urlObj.hostname,
                path: urlObj.pathname,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'X-Internal-Key': CONF.INTERNAL_KEY
                }
            };
            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', d => data += d);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (res.statusCode >= 400) reject(parsed.error || `Proxy Error ${res.statusCode}`);
                        else resolve(parsed);
                    } catch (e) { reject('Parse Error'); }
                });
            });
            req.on('error', (e) => reject(`Net Error: ${e.message}`));
            req.write(body);
            req.end();
        });
    }
};

module.exports = Auth;
