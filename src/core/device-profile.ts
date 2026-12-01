// Pinned facts about the Lenovo ThinkSmart View CD-18781Y with its stock partition layout.
// Source: our own flash logs (flash/flash-images-build*/flash.log) and ref/tsv-lineage FLASHING.md.
// The tool refuses any device or partition table that does not match these values.

export const DEVICE = {
  name: 'Lenovo ThinkSmart View CD-18781Y',
  usb: {
    edl: { vendorId: 0x05c6, productId: 0x9008 },
    lk2ndFastboot: { vendorId: 0x18d1, productId: 0xd00d },
  },
  hwid: '0x000660e160008000',
  pkHash: 'b9eca30dfea4693497b6ac7eec81d006967281e259eb9ac239f9ce6dabb70c14',
  sectorBytes: 512,
  totalSectors: 15269888,
} as const;

/** Firehose programmers we have actually flashed with (PLAN.md §10, check 3). */
export const KNOWN_GOOD_LOADERS: Record<string, string> = {
  '82de738475737c8a31cb64791a2111a459f5f3c7bbc3acfd0970d155498f0887':
    'prog_emmc_firehose_8953_ddr.mbn from CD-18781Y.200628.084 (used for every build so far)',
};

export type WritablePartition = 'system' | 'vendor' | 'userdata' | 'cache' | 'oem' | 'boot';

export interface PartitionSpec {
  name: WritablePartition;
  label: string;
  firstLba: number;
  bytes: number;
}

/** The only partitions the tool can write. aboot, persist, modem, GPT and recovery are not in this table on purpose. */
export const WRITABLE: Record<WritablePartition, PartitionSpec> = {
  boot: { name: 'boot', label: 'boot', firstLba: 790528, bytes: 33554432 },
  system: { name: 'system', label: 'system', firstLba: 923648, bytes: 1610612736 },
  vendor: { name: 'vendor', label: 'vendor', firstLba: 4069376, bytes: 402653184 },
  cache: { name: 'cache', label: 'cache', firstLba: 4980736, bytes: 132120576 },
  oem: { name: 'oem', label: 'metadata (oem)', firstLba: 5307456, bytes: 104857600 },
  userdata: { name: 'userdata', label: 'userdata', firstLba: 6890512, bytes: 4290223616 },
};

/** Write order from flash-clean.sh: boot is always last. */
export const CLEAN_ORDER: WritablePartition[] = ['system', 'vendor', 'userdata', 'cache', 'oem', 'boot'];
export const UPDATE_ORDER: WritablePartition[] = ['system', 'vendor', 'boot'];

/** Image file name for each partition in an image set. */
export const IMAGE_FOR: Record<WritablePartition, string> = {
  system: 'system.img',
  vendor: 'vendor.img',
  boot: 'boot.img',
  userdata: 'userdata-wipe.img',
  cache: 'cache-wipe.img',
  oem: 'metadata-wipe.img',
};

/** Partitions that are unique to one unit; always backed up. Never written by an update; a clean install writes only `oem` of these (WRITABLE). */
export const UNIT_ONLY = ['persist', 'modemst1', 'modemst2', 'fsg', 'fsc', 'devinfo', 'config', 'oem'] as const;

/** What a backup contains (in this order). */
export const BACKUP_PARTITIONS = ['gpt', 'gpt-backup', ...UNIT_ONLY, 'boot', 'vendor', 'system'] as const;

export const KIOSK_SATELLITE = {
  pkg: 'me.jxl.kiosk_satellite',
  repo: 'jxlarrea/kiosk-satellite',
  abiAsset: 'arm64-v8a',
  runtimePermissions: [
    'RECORD_AUDIO', 'CAMERA', 'READ_MEDIA_IMAGES', 'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO',
    'READ_MEDIA_VISUAL_USER_SELECTED', 'ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION',
    'ACCESS_LOCAL_NETWORK', 'BLUETOOTH_SCAN', 'BLUETOOTH_CONNECT', 'NEARBY_WIFI_DEVICES',
    'POST_NOTIFICATIONS', 'READ_LOGS',
  ],
  appOps: [
    'SYSTEM_ALERT_WINDOW', 'WRITE_SETTINGS', 'GET_USAGE_STATS', 'REQUEST_INSTALL_PACKAGES',
    'RUN_IN_BACKGROUND', 'RUN_ANY_IN_BACKGROUND', 'MANAGE_EXTERNAL_STORAGE', 'SCHEDULE_EXACT_ALARM',
  ],
  accessibilityService: '.KioskAccessibilityService',
  notificationListener: '.MediaSessionListener',
  adminReceiver: '.KioskAdminReceiver',
} as const;

export const SHIZUKU = { pkg: 'moe.shizuku.privileged.api', repo: 'RikkaApps/Shizuku' } as const;

/**
 * Pinned Shizuku build. v13.6.0 publishes no digest on GitHub, so the hash is pinned here: the GitHub
 * download and the copy installed on test unit 1 (2026-11-29) are byte-identical.
 */
export const SHIZUKU_APK = {
  version: 'v13.6.0',
  name: 'shizuku-v13.6.0.r1086.2650830c-release.apk',
  bytes: 2571773,
  sha256: '6e273ab0e991c4e79bc8b1bbb9b9dd739ccac1a8712a541a214078886b7b790f',
  url: 'https://github.com/RikkaApps/Shizuku/releases/download/v13.6.0/shizuku-v13.6.0.r1086.2650830c-release.apk',
} as const;
