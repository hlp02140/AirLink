import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ANDROID_DIR = path.join(ROOT, 'android');
const DIST_DIR = path.join(ROOT, 'dist');

const localAppData = process.env.LOCALAPPDATA || '';
const jdkDir = process.env.JAVA_HOME || path.join(localAppData, 'AirLinkBuildTools', 'jdk17');
const gradleDir = process.env.GRADLE_HOME || path.join(localAppData, 'AirLinkBuildTools', 'gradle-8.7');
const sdkRoot = process.env.ANDROID_HOME || path.join(localAppData, 'Android', 'Sdk');
// Pure-ASCII staging dir so Windows AAPT2 never trips on Chinese parent folders (e.g. E:\互传)
const STAGE_DIR = path.join(localAppData, 'AirLinkBuildTools', 'android-stage');

const keytool = path.join(jdkDir, 'bin', 'keytool.exe');
const gradleBat = path.join(gradleDir, 'bin', 'gradle.bat');
const apksigner = path.join(sdkRoot, 'build-tools', '34.0.0', 'apksigner.bat');
const aapt2 = path.join(sdkRoot, 'build-tools', '34.0.0', 'aapt2.exe');
const keystorePath = path.join(ANDROID_DIR, 'app', 'airlink-release.jks');

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const base = path.basename(p);
      return base !== '.gradle' && base !== 'build';
    },
  });
}

function main() {
  if (!fs.existsSync(gradleBat)) {
    throw new Error(`未找到 Gradle: ${gradleBat}`);
  }
  if (!fs.existsSync(sdkRoot)) {
    throw new Error(`未找到 Android SDK: ${sdkRoot}`);
  }

  // 1. Sync shared Web UI assets into android/app/src/main/assets/web
  console.log('[1/4] Syncing shared Web UI assets into Android project...');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-web.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  // 2. Ensure release signing keystore exists
  if (!fs.existsSync(keystorePath)) {
    console.log('[2/4] Generating Android release signing keystore...');
    execFileSync(
      keytool,
      [
        '-genkeypair',
        '-v',
        '-keystore',
        keystorePath,
        '-alias',
        'airlink',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-storepass',
        'airlink2026',
        '-keypass',
        'airlink2026',
        '-dname',
        'CN=AirLink Transfer, OU=Mobile, O=AirLink, L=Local, ST=Local, C=CN',
      ],
      { stdio: 'inherit' }
    );
  } else {
    console.log('[2/4] Using existing release signing keystore.');
  }

  // 3. Stage to pure-ASCII path & run Gradle assembleRelease
  console.log(`[3/4] Staging project to ASCII build dir (${STAGE_DIR}) & compiling Release APK...`);
  copyDirClean(ANDROID_DIR, STAGE_DIR);
  const escapedSdk = sdkRoot.replace(/\\/g, '\\\\');
  fs.writeFileSync(path.join(STAGE_DIR, 'local.properties'), `sdk.dir=${escapedSdk}\n`, 'utf8');

  const env = {
    ...process.env,
    JAVA_HOME: jdkDir,
    ANDROID_HOME: sdkRoot,
    ANDROID_SDK_ROOT: sdkRoot,
    PATH: `${path.join(jdkDir, 'bin')};${path.join(gradleDir, 'bin')};${process.env.PATH || ''}`,
  };

  execFileSync('cmd.exe', ['/c', gradleBat, 'assembleRelease', '--no-daemon', '--stacktrace'], {
    cwd: STAGE_DIR,
    env,
    stdio: 'inherit',
  });

  const builtApk = path.join(STAGE_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  if (!fs.existsSync(builtApk)) {
    throw new Error(`未找到构建产出的 APK: ${builtApk}`);
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outApk = path.join(DIST_DIR, '轻传-AirLink-Android.apk');
  fs.copyFileSync(builtApk, outApk);

  // 4. Verify APK signature & manifest metadata
  console.log('[4/4] Verifying APK signature and metadata...');
  if (fs.existsSync(apksigner)) {
    execFileSync('cmd.exe', ['/c', apksigner, 'verify', '--print-certs', outApk], {
      env,
      stdio: 'inherit',
    });
  }
  if (fs.existsSync(aapt2)) {
    const badging = execFileSync(aapt2, ['dump', 'badging', outApk], { encoding: 'utf8' });
    const summaryLines = badging
      .split(/\r?\n/)
      .filter((l) => /^(package:|sdkVersion:|targetSdkVersion:|application-label:|launchable-activity:)/.test(l));
    console.log(summaryLines.join('\n'));
  }

  const sizeMb = (fs.statSync(outApk).size / (1024 * 1024)).toFixed(2);
  console.log(`\nAndroid Release APK ready -> ${outApk} (${sizeMb} MB)`);
}

main();
