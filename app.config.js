export default ({ config }) => {
  const mapboxDownloadToken = process.env.RNMAPBOX_MAPS_DOWNLOAD_TOKEN;

  if (!mapboxDownloadToken) {
    console.warn('⚠️ RNMAPBOX_MAPS_DOWNLOAD_TOKEN not found in .env file!');
  }

  return {
    ...config,
    name: "Livio",
    slug: "livio",
    scheme: "livio",
    version: "1.0.11",
    orientation: "default",
    icon: "./assets/icon.png",
    userInterfaceStyle: "light",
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
        NSLocationWhenInUseUsageDescription: "Livio uses your location to track your race progress in real-time.",
        NSLocationAlwaysAndWhenInUseUsageDescription: "Livio needs background location access to track your race even when the app is minimized.",
        NSLocationAlwaysUsageDescription: "Livio requires continuous location access to provide accurate race tracking.",
        NSMotionUsageDescription: "Livio uses motion data during active race tracking to improve location accuracy and optimize battery usage.",
        NSCameraUsageDescription: "Livio uses your camera to take a profile photo, for example to set or update your athlete profile picture.",
        NSPhotoLibraryUsageDescription: "Livio accesses your photo library so you can select a profile picture, for example to personalize your athlete profile.",
        UIBackgroundModes: ["remote-notification", "location", "fetch", "processing"],
        BGTaskSchedulerPermittedIdentifiers: ["com.transistorsoft.fetch"],
        TSLocationManagerLicense: process.env.TSLOCATIONMANAGER_LICENSE ?? "",
        LSSupportsOpeningDocumentsInPlace: true,
        GOOGLE_ANALYTICS_DEFAULT_ALLOW_AD_PERSONALIZATION_SIGNALS: false,
        GOOGLE_ANALYTICS_IDFV_COLLECTION_ENABLED: false,
        ITSAppUsesNonExemptEncryption: false,
        ...(process.env.EXPO_PUBLIC_ENV !== "production" && {
          NSAppTransportSecurity: {
            NSAllowsArbitraryLoads: true
          }
        }),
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
        "aps-environment": process.env.EXPO_PUBLIC_ENV === "production"
          ? "production"
          : "development"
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
          "com.google.android.gms.permission.AD_ID"   // ✅ ADD — blocks Firebase ad ID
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
            usesCleartextTraffic: process.env.EXPO_PUBLIC_ENV !== "production",  // ⚠️ Remove before production
            enableProguardInReleaseBuilds: true,
            enableShrinkResourcesInReleaseBuilds: true,
            enableSeparateBuildPerCPUArchitecture: true,
            useLegacyPackaging: true,
          }
        }
      ],
      // No token here: this config is copied into the app and every update. The map package
      // reads RNMAPBOX_MAPS_DOWNLOAD_TOKEN from the build environment itself.
      "@rnmapbox/maps",
      "expo-asset",
      [
        "expo-location",
        {
          locationAlwaysAndWhenInUsePermission: "Allow Livio to use your location to track your race progress.",
          locationAlwaysPermission: "Allow Livio to use your location even when the app is in the background.",
          locationWhenInUsePermission: "Allow Livio to use your location to track your race progress.",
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
      "expo-secure-store",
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
    },
    runtimeVersion: {
      policy: "appVersion"
    }
  };
};