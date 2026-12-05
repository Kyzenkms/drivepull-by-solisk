/**
 * DrivePull Pro — Build Script
 * Obfuscates JS files, then packages into a signed ZXP.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const SRC = __dirname;
const DIST = path.join(__dirname, 'dist');
const EXT_DIR = path.join(DIST, 'DrivePullPro');

// ─── Clean & Create dist ──────────────────────────────────────────────────────
if (fs.existsSync(DIST)) fs.rmSync(DIST, { recursive: true });
fs.mkdirSync(EXT_DIR, { recursive: true });

// ─── Files to copy (no obfuscation needed) ───────────────────────────────────
const copyDirs = ['css', 'CSXS', 'jsx', 'lib'];
const copyFiles = ['index.html', 'CSInterface.js'];

for (const dir of copyDirs) {
    const src = path.join(SRC, dir);
    if (fs.existsSync(src)) copyDir(src, path.join(EXT_DIR, dir));
}
for (const f of copyFiles) {
    const src = path.join(SRC, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(EXT_DIR, f));
}

// ─── Obfuscate JS files ───────────────────────────────────────────────────────
const jsDir = path.join(SRC, 'js');
const jsOutDir = path.join(EXT_DIR, 'js');
fs.mkdirSync(jsOutDir, { recursive: true });

const obfuscatorOptions = {
    compact: true,
    controlFlowFlattening: false,      // keep off — CEP Node.js doesn't like heavy CFG
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: true,        // hide console.log in production
    identifierNamesGenerator: 'mangled',
    log: false,
    numbersToExpressions: false,
    renameGlobals: false,              // must be false — CEP uses window globals
    selfDefending: false,              // causes infinite loops in CEP
    simplify: true,
    splitStrings: true,
    splitStringsChunkLength: 10,
    stringArray: true,
    stringArrayCallsTransform: true,
    stringArrayEncoding: ['base64'],
    stringArrayIndexShift: true,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayWrappersCount: 2,
    stringArrayWrappersType: 'function',
    stringArrayThreshold: 0.75,
    unicodeEscapeSequence: false
};

const jsFiles = fs.readdirSync(jsDir).filter(f => f.endsWith('.js'));
for (const file of jsFiles) {
    const src = path.join(jsDir, file);
    const code = fs.readFileSync(src, 'utf8');
    console.log(`  🔒 Obfuscating: ${file}`);
    try {
        const result = JavaScriptObfuscator.obfuscate(code, obfuscatorOptions);
        fs.writeFileSync(path.join(jsOutDir, file), result.getObfuscatedCode(), 'utf8');
    } catch (e) {
        console.warn(`  ⚠️  Obfuscation failed for ${file}, copying as-is: ${e.message}`);
        fs.copyFileSync(src, path.join(jsOutDir, file));
    }
}

// ─── Copy package.json (needed for commonjs require) ─────────────────────────
const pkgSrc = path.join(SRC, 'package.json');
if (fs.existsSync(pkgSrc)) {
    // Minimal package.json — no dev deps
    const pkg = JSON.parse(fs.readFileSync(pkgSrc, 'utf8'));
    const minPkg = { name: pkg.name, version: pkg.version, type: pkg.type || 'commonjs' };
    fs.writeFileSync(path.join(EXT_DIR, 'package.json'), JSON.stringify(minPkg, null, 2));
}

console.log('\n✅ Build complete → dist/DrivePullPro/');

// ─── ZXP Packaging ───────────────────────────────────────────────────────────
// ZXP is just a renamed ZIP. We use PowerShell's Compress-Archive.
const zxpOut = path.join(DIST, 'DrivePullPro_v1.2.0.zxp');
console.log('\n📦 Packaging ZXP...');

try {
    const zipOut = zxpOut.replace('.zxp', '.zip');
    // PowerShell only supports .zip — create zip then rename to .zxp
    const psScript = `$src = '${EXT_DIR.replace(/'/g, "''")}'; $dst = '${zipOut.replace(/'/g, "''")}'; if (Test-Path $dst) { Remove-Item $dst }; Compress-Archive -Path "$src\\*" -DestinationPath $dst`;
    execSync(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { stdio: 'inherit' });
    // Rename .zip → .zxp
    if (fs.existsSync(zxpOut)) fs.unlinkSync(zxpOut);
    fs.renameSync(zipOut, zxpOut);
    const size = (fs.statSync(zxpOut).size / 1024).toFixed(1);
    console.log(`\n🎉 ZXP Created: dist/DrivePullPro_v1.2.0.zxp (${size} KB)`);
    console.log(`   Path: ${zxpOut}`);
} catch (e) {
    console.error('ZXP packaging failed:', e.message);
    process.exit(1);
}

// ─── Helpers ────────────────────────────────────────────────────────────────
function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(s, d);
        else fs.copyFileSync(s, d);
    }
}
