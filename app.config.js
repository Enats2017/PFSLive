const fs = require('fs');
const path = require('path');
const purposeTexts = require('./locales/en.json').ios;

// ✅ Signed updates (cyber audit 11.03): with this PUBLIC certificate in the repo, a build only accepts an
// `eas update` signed with its private key (kept by the owner, never here). No file = unsigned, as before.
// Steps: docs/cyber-audit-app-deploy.md. Adding, replacing or removing it needs a new `version` + store build.
const UPDATE_CERTIFICATE = './certs/certificate.pem';
// Not in development: `npm start` would then need the private key.
const signsUpdates = process.env.EXPO_PUBLIC_ENV !== 'development' && fs.existsSync(path.join(__dirname, UPDATE_CERTIFICATE));

export default ({ config }) => {
  const mapboxDownloadToken = process.env.RNMAPBOX_MAPS_DOWNLOAD_TOKEN;

  if (!mapboxDownloadToken) {
    console.warn('⚠️ RNMAPBOX_MAPS_DOWNLOAD_TOKEN not found in .env file!');
  }

  // ✅ FAIL CLOSED (cyber audit 2026-12-24): http, ATS exceptions and the APNs
  // sandbox only for our own internal builds. A missing or misspelled
  // EXPO_PUBLIC_ENV is a production build (same rule: src/constants/buildEnv.ts).
  const isTestBuild = ["development", "preview"].includes(process.env.EXPO_PUBLIC_ENV);

  return {
    ...config,
    name: "Livio",
    slug: "livio",
    scheme: "livio",
    version: "1.0.11",
    orientation: "default",
    icon: "./assets/icon.png",
    userInterfaceStyle: "light",
    // ✅ iOS permission texts per language (en is also the default in infoPlist)
    locales: { en: "./locales/en.json", nl: "./locales/nl.json", fr: "./locales/fr.json" },
    newArchEnabled: true,

    splash: {
      image: "./assets/splash-icon.png",
      resizeMode: "contain",
      backgroundColor: "#D5DA28"
    },

    assetBundlePatterns: ["**/*"],

    // ✅ iOS Configuration
    ios: {
      supportsTablet: true,
      bundleIdentifier: "eu.passionforsports.livio",
      googleServicesFile: process.env.GOOGLE_SERVICES_PLIST ?? "./GoogleService-Info.plist",
      buildNumber: "1",
      infoPlist: {
        ...purposeTexts,
        UIBackgroundModes: ["remote-notification", "location", "fetch", "processing"],
        BGTaskSchedulerPermittedIdentifiers: ["com.transistorsoft.fetch"],
        TSLocationManagerLicense: process.env.TSLOCATIONMANAGER_LICENSE ?? "",
        LSSupportsOpeningDocumentsInPlace: true,
        GOOGLE_ANALYTICS_DEFAULT_ALLOW_AD_PERSONALIZATION_SIGNALS: false,
        GOOGLE_ANALYTICS_IDFV_COLLECTION_ENABLED: false,
        ITSAppUsesNonExemptEncryption: false,
        // ✅ Always written, so no template or plugin default decides it.
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: isTestBuild
        },
        // ✅ Register GPX file type handler for iOS share extension
        CFBundleDocumentTypes: [
          {
            CFBundleTypeName: "GPX File",
            CFBundleTypeRole: "Viewer",
            LSHandlerRank: "Alternate",
            LSItemContentTypes: [
              "com.topografix.gpx",
              "public.xml"
            ]
          }
        ],
        UTImportedTypeDeclarations: [
          {
            UTTypeIdentifier: "com.topografix.gpx",
            UTTypeDescription: "GPX File",
            UTTypeConformsTo: ["public.xml", "public.text"],
            UTTypeTagSpecification: {
              "public.filename-extension": ["gpx"],
              "public.mime-type": "application/gpx+xml"
            }
          }
        ]
      },
      entitlements: {
        "aps-environment": isTestBuild ? "development" : "production"
      }
    },

    // ✅ Android Configuration
    android: {
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#D5DA28"
      },
      package: "eu.passionforsports.livio",
      versionCode: 1,
      googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? "./google-services.json",
      allowBackup: true,
      permissions: [
        "ACCESS_FINE_LOCATION",
        "ACCESS_COARSE_LOCATION",
        "ACCESS_BACKGROUND_LOCATION",
        "ACTIVITY_RECOGNITION",
        "POST_NOTIFICATIONS",
        "FOREGROUND_SERVICE",
        "FOREGROUND_SERVICE_LOCATION",
        "REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"
      ],
      blockedPermissions: [
          "com.google.android.gms.permission.AD_ID",   // ✅ ADD — blocks Firebase ad ID
          // ✅ Added by libraries / the template, used by nothing (cyber audit 2026-12-24)
          "android.permission.RECORD_AUDIO",
          "android.permission.SYSTEM_ALERT_WINDOW"
      ],
      // ✅ GPX intent filters — withGpxShareIntent plugin handles native wiring
      intentFilters: [
        {
          action: "VIEW",
          category: ["DEFAULT"],
          data: [
            { mimeType: "application/gpx+xml" },
            { mimeType: "text/xml" },
            { mimeType: "application/xml" },
            { mimeType: "application/octet-stream" },
          ]
        },
        {
          action: "SEND",
          category: ["DEFAULT"],
          data: [
            { mimeType: "application/gpx+xml" },
            { mimeType: "text/xml" },
            { mimeType: "application/xml" },
            { mimeType: "application/octet-stream" },
          ]
        }
      ],
      edgeToEdgeEnabled: true,
      predictiveBackGestureEnabled: false,
      jsEngine: "hermes"
    },

    // ✅ Web Configuration
    web: {
      favicon: "./assets/favicon.png"
    },

    // ✅ Plugins
    plugins: [
      ["@react-native-firebase/app", { "ios": { "disableSPM": true } }],                    // ← ADD (first, before others that need it)
      ["@react-native-firebase/analytics", { "ios": { "withoutAdIdSupport": true } }],  // ← ADD (GDPR-friendly, no Ad ID)
      // ✅ Custom plugin — handles GPX share/view intent wiring for Android
      "./plugins/withGpxShareIntent",
      [
        "expo-build-properties",
        {
          ios: {
            useFrameworks: "static"      // ← ADD: required by Firebase (and compatible with Mapbox)
          },
          android: {
            usesCleartextTraffic: isTestBuild,
            enableProguardInReleaseBuilds: true,
            enableShrinkResourcesInReleaseBuilds: true,
            enableSeparateBuildPerCPUArchitecture: true,
            useLegacyPackaging: true,
          }
        }
      ],
      [
        "@rnmapbox/maps",
        {
          RNMAPBOX_MAPS_DOWNLOAD_TOKEN: mapboxDownloadToken
        }
      ],
      "expo-asset",
      [
        "expo-location",
        {
          // ✅ The plugin's texts win over ios.infoPlist, so they are the same ones
          // (the generic "Allow Livio to..." replaced our purpose texts until 2026-12-24).
          locationAlwaysAndWhenInUsePermission: purposeTexts.NSLocationAlwaysAndWhenInUseUsageDescription,
          locationAlwaysPermission: purposeTexts.NSLocationAlwaysUsageDescription,
          locationWhenInUsePermission: purposeTexts.NSLocationWhenInUseUsageDescription,
          // ✅ These generate the correct AndroidManifest.xml entries for background
          // location and foreground service. Raw permissions array alone is not enough —
          // expo-location plugin wires additional service declarations in the manifest.
          isHighAccuracyEnabled: true,
          isAndroidBackgroundLocationEnabled: true,
          isAndroidForegroundServiceEnabled: true,
          // ✅ iOS: enables location in UIBackgroundModes via plugin (supplements
          // the manual UIBackgroundModes entry in infoPlist above).
          isIosBackgroundLocationEnabled: true,
        }
      ],
      "expo-background-task",
      [
        "react-native-background-geolocation",
        {
          license: process.env.TRANSISTOR_LICENSE_KEY ?? "",  // ← empty for DEBUG/development, add key for preview/production
          enableHeadless: true
        }
      ],
      "expo-font",
      "expo-localization",
      ["expo-secure-store", { faceIDPermission: false }],   // no biometric prompt is used
      [
        "expo-image-picker",
        {
          cameraPermission: purposeTexts.NSCameraUsageDescription,
          photosPermission: purposeTexts.NSPhotoLibraryUsageDescription,
          microphonePermission: false,   // photos only, never video
        }
      ],
      "expo-iap",
      "@react-native-community/datetimepicker",
      [
        "expo-notifications",
        {
          icon: "./assets/notification-icon.png",
          color: "#D5DA28",
          defaultChannel: "default",
          sounds: [],
          mode: "production"
        }
      ],
      "./plugins/withFirebaseDisableSPM",
    ],

    // ✅ Extra Configuration
    extra: {
      eas: {
        projectId: "e72144dd-72cd-47f1-8409-125734130233"
      }
    },
    

    // ✅ Organization Owner
    owner: "livio_app",

    // ✅ Updates Configuration
    updates: {
      url: "https://u.expo.dev/e72144dd-72cd-47f1-8409-125734130233",
      fallbackToCacheTimeout: 5000,  // ← add this line
      ...(signsUpdates && {
        codeSigningCertificate: UPDATE_CERTIFICATE,
        codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
      }),
    },
    runtimeVersion: {
      policy: "appVersion"
    }
  };
};