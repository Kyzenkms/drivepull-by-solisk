const config = {
    // 1. Google OAuth (Public Client ID)
    CLIENT_ID: '536605050338-eslmc41pviiid9l6493kh8ol7p796anl.apps.googleusercontent.com',

    // 2. Control Center (The Bootstrap URL)
    // To switch to Cloudflare, you only ever need to change THIS URL or keep it redirected.
    BOOTSTRAP_URL: 'https://drivepull.solisk.org/api/manifest',

    // 3. Current Endpoints (Falling back to Hardcoded if server is down)
    AUTH_PROXY_URL: 'https://drivepull.solisk.org/api/token',
    PROXY_BROWSE_URL: 'https://drivepull.solisk.org/api/browse',
    PROXY_DOWNLOAD_URL: 'https://drivepull.solisk.org/api/download',
    PROXY_PREVIEW_URL: 'https://drivepull.solisk.org/api/preview',
    PROXY_VALIDATE_URL: 'https://drivepull.solisk.org/api/validate',

    SCOPES: [
        'openid',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile'
    ],

    // 5. Security
    INTERNAL_KEY: 'dp_v1_secure_8819277712',
    SUPABASE_URL: 'https://ddzfhzrwwqmppqrfozpf.supabase.co',
    SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRkemZoenJ3d3FtcHBxcmZvenBmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE4MjQ3OTQsImV4cCI6MjA4NzQwMDc5NH0.XVJqiR2VjDZp3iIwsMfOy4Gh7bAb-UvUFnTYXKke750',

    // 6. Local State
    LICENSE_KEY: localStorage.getItem('dp_license_key') || 'DEMO',

    /**
     * DYNAMIC SYNC: Updates endpoints from the server
     */
    sync: async function () {
        // Load cached endpoints first for instant booot
        const cached = localStorage.getItem('dp_remote_config');
        if (cached) {
            try {
                const data = JSON.parse(cached);
                if (data.auth) this.AUTH_PROXY_URL = data.auth;
                if (data.browse) this.PROXY_BROWSE_URL = data.browse;
                if (data.download) this.PROXY_DOWNLOAD_URL = data.download;
                if (data.preview) this.PROXY_PREVIEW_URL = data.preview;
                if (data.validate) this.PROXY_VALIDATE_URL = data.validate;
            } catch (e) { }
        }

        try {
            const controller = new AbortController();
            const id = setTimeout(() => controller.abort(), 4000);
            const res = await fetch(this.BOOTSTRAP_URL, {
                signal: controller.signal,
                headers: { 'X-Internal-Key': this.INTERNAL_KEY }
            });
            clearTimeout(id);

            if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
                const data = await res.json();
                if (data.endpoints) {
                    if (data.endpoints.auth) this.AUTH_PROXY_URL = data.endpoints.auth;
                    if (data.endpoints.browse) this.PROXY_BROWSE_URL = data.endpoints.browse;
                    if (data.endpoints.download) this.PROXY_DOWNLOAD_URL = data.endpoints.download;
                    if (data.endpoints.preview) this.PROXY_PREVIEW_URL = data.endpoints.preview;
                    if (data.endpoints.validate) this.PROXY_VALIDATE_URL = data.endpoints.validate;

                    // Cache for next time
                    localStorage.setItem('dp_remote_config', JSON.stringify(data.endpoints));
                    console.log("🚀 Remote Config Updated.");
                }
            }
        } catch (e) {
            console.log("ℹ️ Background sync skipped.");
        }
    }
};

module.exports = config;
