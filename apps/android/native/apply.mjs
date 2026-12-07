// Applies ShelfSync's native code and manifest entries to the Capacitor-generated
// android/ project. Idempotent: safe to run after every `cap add` / `cap sync`.
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const src = 'android/app/src/main';
const pkgDir = `${src}/java/app/shelfsync/android`;
for (const f of readdirSync('native/java')) cpSync(`native/java/${f}`, `${pkgDir}/${f}`);

const manifestPath = `${src}/AndroidManifest.xml`;
let m = readFileSync(manifestPath, 'utf8');
const perms = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.ACCESS_WIFI_STATE',
  'android.permission.CHANGE_WIFI_MULTICAST_STATE',
  'android.permission.MANAGE_EXTERNAL_STORAGE',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
  'android.permission.POST_NOTIFICATIONS',
];
for (const p of perms) {
  if (!m.includes(`"${p}"`)) m = m.replace('</manifest>', `    <uses-permission android:name="${p}" />\n</manifest>`);
}
// App data holds the library key and op log: keep it out of cloud and device-to-device backups.
m = m.replace(/android:allowBackup="true"/, 'android:allowBackup="false"');
if (!m.includes('android:allowBackup')) m = m.replace('<application', '<application\n        android:allowBackup="false"');
mkdirSync(`${src}/res/xml`, { recursive: true });
writeFileSync(
  `${src}/res/xml/data_extraction_rules.xml`,
  `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup><exclude domain="root" /><exclude domain="file" /><exclude domain="database" /><exclude domain="sharedpref" /><exclude domain="external" /></cloud-backup>
    <device-transfer><exclude domain="root" /><exclude domain="file" /><exclude domain="database" /><exclude domain="sharedpref" /><exclude domain="external" /></device-transfer>
</data-extraction-rules>
`,
);
if (!m.includes('android:dataExtractionRules')) m = m.replace('<application', '<application\n        android:dataExtractionRules="@xml/data_extraction_rules"');
if (!m.includes('android:fullBackupContent')) m = m.replace('<application', '<application\n        android:fullBackupContent="false"');
// LAN devices are reached over plain HTTP (there is no certificate for 192.168.x.y); see README.
if (!m.includes('usesCleartextTraffic')) m = m.replace('<application', '<application\n        android:usesCleartextTraffic="true"');
if (!m.includes('.ShelfService')) {
  m = m.replace(
    '</application>',
    `    <service
            android:name=".ShelfService"
            android:exported="false"
            android:foregroundServiceType="specialUse">
            <property
                android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
                android:value="Serves the user's own e-books to their other devices on the local network" />
        </service>
    </application>`,
  );
}
// Android 11+ package visibility: lets the read-aloud plugin find the system TTS engine
if (!m.includes('android.intent.action.TTS_SERVICE')) {
  m = m.replace('</manifest>', `    <queries>
        <intent>
            <action android:name="android.intent.action.TTS_SERVICE" />
        </intent>
    </queries>
</manifest>`);
}
writeFileSync(manifestPath, m);

// Release builds: signed with the key in ~/.shelfsync-release (or SHELF_SIGNING=<keystore.properties>),
// kept out of the repo; one APK per CPU type, since each carries its own copy of Node.
const gradlePath = 'android/app/build.gradle';
let g = readFileSync(gradlePath, 'utf8');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
g = g.replace(/versionName "[^"]*"/, `versionName "${version}"`);
// Android installs an update only over a lower versionCode: derive it from the version (0.1.1 -> 101).
const [maj, min, pat] = version.split('.').map(Number);
g = g.replace(/versionCode \d+/, `versionCode ${maj * 10000 + min * 100 + pat}`);
if (!g.includes('shelfSigning')) {
  g = g.replace(
    'android {',
    `def shelfSigning = new Properties()
def shelfSigningFile = file(System.getenv('SHELF_SIGNING') ?: "\${System.getProperty('user.home')}/.shelfsync-release/keystore.properties")
if (shelfSigningFile.exists()) shelfSigningFile.withInputStream { shelfSigning.load(it) }

android {
    signingConfigs {
        release {
            if (shelfSigning['storeFile']) {
                storeFile file(shelfSigning['storeFile'])
                storePassword shelfSigning['storePassword']
                keyAlias shelfSigning['keyAlias']
                keyPassword shelfSigning['keyPassword']
            }
        }
    }
    splits {
        abi {
            enable true
            reset()
            include 'arm64-v8a', 'armeabi-v7a', 'x86_64'
            universalApk false
        }
    }`,
  );
  g = g.replace(
    "            minifyEnabled false\n",
    "            minifyEnabled false\n            if (shelfSigning['storeFile']) signingConfig signingConfigs.release\n",
  );
}
writeFileSync(gradlePath, g);
console.log('native code and manifest applied');
