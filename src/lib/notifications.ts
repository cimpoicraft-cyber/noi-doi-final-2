import {
  CalendarEveningEvent,
  EveningCountdown,
  NotificationPreferences,
  NotificationTypeKey,
  PushSubscriptionData,
  SpecialDatesConfig,
} from '../types';
import {
  clearMyPushSubFromProfileMeta,
  deletePushTokenFromFirestore,
  fetchRoomProfileSlotMeta,
  getDeviceClientId,
  savePushTokenToFirestore,
} from './coupleSync';
import {DEFAULT_NOTIFICATION_PREFERENCES} from './storage';

export const DISCREET_NOTIFICATION_ALIASES = [
  'Noi Doi',
  'Notițe',
  'Agendă',
  'Memento',
] as const;

export type AppNotificationPermission =
  | 'granted'
  | 'denied'
  | 'default'
  | 'unsupported';

export interface NotificationSupportInfo {
  supported: boolean;
  pushSupported: boolean;
  permission: AppNotificationPermission;
  inIframe: boolean;
  isIOS: boolean;
  isAndroid: boolean;
  isStandalone: boolean;
  androidOnlyBlocked: boolean;
}

export interface RequestNotificationResult {
  permission: AppNotificationPermission;
  message: string;
  needsSystemSettings: boolean;
}

const VAPID_PUB_STORAGE_KEY = 'noi_doi_vapid_pub_v1';
const MY_ENDPOINT_STORAGE_KEY = 'noi_doi_my_endpoint_v1';
let cachedDevicePushEndpoint = '';

export function getCachedDevicePushEndpoint(): string {
  if (cachedDevicePushEndpoint) return cachedDevicePushEndpoint;
  if (typeof window !== 'undefined') {
    try {
      const stored = localStorage.getItem(MY_ENDPOINT_STORAGE_KEY) || '';
      if (stored) {
        cachedDevicePushEndpoint = stored;
        return stored;
      }
    } catch {
      // Ignore storage read error
    }
  }
  return '';
}

function setCachedDevicePushEndpoint(endpoint: string): void {
  cachedDevicePushEndpoint = endpoint;
  if (typeof window !== 'undefined') {
    try {
      if (endpoint) {
        localStorage.setItem(MY_ENDPOINT_STORAGE_KEY, endpoint);
      } else {
        localStorage.removeItem(MY_ENDPOINT_STORAGE_KEY);
      }
    } catch {
      // Ignore storage write error
    }
  }
}

function detectIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function detectIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as {standalone?: boolean}).standalone === true
  );
}

export function getNotificationSupportInfo(): NotificationSupportInfo {
  const inIframe = detectIframe();
  const isIOS = detectIOS();
  const isAndroid = isAndroidDevice();
  const isStandalone = detectStandalone();
  const androidOnlyBlocked = !isAndroid;
  const rawPushSupported =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window;

  if (
    androidOnlyBlocked ||
    typeof window === 'undefined' ||
    !('Notification' in window)
  ) {
    return {
      supported: false,
      pushSupported: false,
      permission: 'unsupported',
      inIframe,
      isIOS,
      isAndroid,
      isStandalone,
      androidOnlyBlocked,
    };
  }

  return {
    supported: true,
    pushSupported: rawPushSupported,
    permission: Notification.permission,
    inIframe,
    isIOS,
    isAndroid,
    isStandalone,
    androidOnlyBlocked: false,
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function sameUint8Array(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface CachedRoomPushEntry {
  fetchedAt: number;
  pushSubs: {
    p1?: PushSubscriptionData;
    p2?: PushSubscriptionData;
    p1Extra?: PushSubscriptionData;
    p2Extra?: PushSubscriptionData;
  };
}

const roomPushSubsCache = new Map<string, CachedRoomPushEntry>();

export function primeRoomPushSubsCache(
  pairCode: string,
  pushSubs?: CachedRoomPushEntry['pushSubs'] | null
): void {
  if (!pairCode || !pushSubs) return;
  const existing = roomPushSubsCache.get(pairCode)?.pushSubs || {};
  roomPushSubsCache.set(pairCode, {
    fetchedAt: Date.now(),
    pushSubs: {
      ...existing,
      ...pushSubs,
    },
  });
}

function getSwScriptDescriptor(): {url: string; type: WorkerType} {
  const isDev = Boolean(
    typeof import.meta !== 'undefined' &&
      (import.meta as {env?: {DEV?: boolean}}).env?.DEV
  );
  return isDev
    ? {url: '/dev-sw.js?dev-sw', type: 'module'}
    : {url: '/sw.js', type: 'classic'};
}

async function waitForActiveWorker(
  reg: ServiceWorkerRegistration,
  timeoutMs = 3000
): Promise<ServiceWorkerRegistration> {
  if (reg.waiting) {
    try {
      reg.waiting.postMessage({type: 'SKIP_WAITING'});
    } catch {
      // Ignore skipWaiting postMessage error
    }
  }
  if (reg.active && !reg.installing && !reg.waiting) {
    return reg;
  }

  await Promise.race([
    new Promise<void>((resolve) => {
      const done = () => resolve();
      if (reg.active && !reg.waiting) {
        done();
        return;
      }
      const onController = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', onController);
        done();
      };
      navigator.serviceWorker.addEventListener('controllerchange', onController);
      const target = reg.installing || reg.waiting;
      if (target) {
        target.addEventListener('statechange', () => {
          if (target.state === 'activated' || reg.active) {
            navigator.serviceWorker.removeEventListener('controllerchange', onController);
            done();
          }
        });
      }
    }),
    new Promise<void>((resolve) => window.setTimeout(resolve, timeoutMs)),
  ]);
  return reg;
}

async function getActiveSwRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    let existing =
      (await navigator.serviceWorker.getRegistration('/')) ||
      (await navigator.serviceWorker.getRegistration());

    if (!existing) {
      const desc = getSwScriptDescriptor();
      try {
        existing = await navigator.serviceWorker.register(desc.url, {
          scope: '/',
          type: desc.type,
        });
      } catch {
        // Fallback to classic /sw.js or ready registration
      }
    }

    if (existing) {
      if (existing.active && !existing.installing && !existing.waiting) {
        return existing;
      }
      await waitForActiveWorker(existing, 2500);
      if (existing.active) {
        return existing;
      }
    }

    const readyReg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) =>
        window.setTimeout(() => resolve(null), 8000)
      ),
    ]);
    return readyReg || existing || null;
  } catch {
    return null;
  }
}

export function isWithinQuietHours(
  prefs?: NotificationPreferences | null
): boolean {
  if (!prefs || !prefs.quietHoursEnabled) return false;
  const parseHHMM = (val: string, fallback: number): number => {
    const [h, m] = (val || '').split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return fallback;
    return Math.min(23, Math.max(0, h)) * 60 + Math.min(59, Math.max(0, m));
  };
  const startMin = parseHHMM(prefs.quietStart, 23 * 60);
  const endMin = parseHHMM(prefs.quietEnd, 8 * 60);
  if (startMin === endMin) return false;
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  return nowMin >= startMin || nowMin < endMin;
}

const DISCREET_BODY_BY_TYPE: Record<NotificationTypeKey, string> = {
  secretChallenges: 'Ai primit un mesaj nou.',
  dailyChallenge: 'Ai un memento nou pentru astăzi.',
  eveningCountdown: 'Ai un memento programat.',
  coupons: 'Ai o notificare nouă.',
  calendar: 'Ai un eveniment apropiat în agendă.',
  specialDates: 'Astăzi este o zi notată în calendar.',
  afterCheckIn: 'Nu uita să îți actualizezi notițele.',
  partnerActivity: 'Ai o actualizare nouă.',
  dailyRoulette: 'Ai o propunere nouă pentru diseară.',
  vacationTeaser: 'Ai un nou mesaj de călătorie.',
};

export function formatNotificationForDisplay(
  prefs: NotificationPreferences | undefined | null,
  opts: {
    title: string;
    body: string;
    notifType?: NotificationTypeKey;
  }
): {title: string; body: string; icon: string; badge: string} {
  const effective = prefs || DEFAULT_NOTIFICATION_PREFERENCES;
  if (effective.discreetMode === false) {
    return {
      title: opts.title,
      body: opts.body,
      icon: '/pwa-192x192.png',
      badge: '/notif-badge.png',
    };
  }
  const alias = effective.discreetAlias?.trim() || 'Noi Doi';
  const neutralBody =
    (opts.notifType && DISCREET_BODY_BY_TYPE[opts.notifType]) ||
    'Ai un memento nou.';
  const icon =
    effective.discreetIcon === 'brand' ? '/pwa-192x192.png' : '/discreet-icon.png';
  return {
    title: alias,
    body: neutralBody,
    icon,
    badge: '/notif-badge.png',
  };
}

export async function syncWebPushSubscription(
  pairCode: string,
  partnerSlot: 0 | 1,
  forceRenew = false,
  prefs?: NotificationPreferences
): Promise<{
  ok: boolean;
  subscription: PushSubscriptionData | null;
  reason?: string;
}> {
  if (!isAndroidDevice()) {
    return {
      ok: false,
      subscription: null,
      reason: 'Notificările sunt activate exclusiv pentru telefoane Android.',
    };
  }
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    Notification.permission !== 'granted'
  ) {
    return {ok: false, subscription: null, reason: 'Permisiunea nu este acordată.'};
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return {
      ok: false,
      subscription: null,
      reason: 'Browserul nu suportă Web Push în fundal.',
    };
  }

  try {
    const keyRes = await fetch('/api/push/vapid-public-key', {
      cache: 'no-store',
    });
    const keyCt = keyRes.headers.get('content-type') || '';
    if (!keyRes.ok || !keyCt.includes('application/json')) {
      return {
        ok: false,
        subscription: null,
        reason: keyCt.includes('text/html')
          ? 'Sesiunea browserului necesită reîmprospătare (reîncarcă pagina).'
          : 'Serverul de notificări push nu a răspuns.',
      };
    }
    const {publicKey} = (await keyRes.json()) as {publicKey?: string};
    if (!publicKey) {
      return {
        ok: false,
        subscription: null,
        reason: 'Cheia push a serverului lipsește.',
      };
    }

    const reg = await getActiveSwRegistration();
    if (!reg || !reg.pushManager) {
      return {
        ok: false,
        subscription: null,
        reason: 'Service Worker-ul aplicației nu este activ încă.',
      };
    }

    const appServerKey = urlBase64ToUint8Array(publicKey);
    let sub = await reg.pushManager.getSubscription();

    let storedVapidPub = '';
    try {
      storedVapidPub = localStorage.getItem(VAPID_PUB_STORAGE_KEY) || '';
    } catch {
      // Ignore storage read failure
    }

    const optionKeyDiffers = Boolean(
      sub &&
        sub.options?.applicationServerKey &&
        !sameUint8Array(new Uint8Array(sub.options.applicationServerKey), appServerKey)
    );
    const storedKeyDiffers = Boolean(
      sub && storedVapidPub && storedVapidPub !== publicKey
    );

    if (sub && (forceRenew || optionKeyDiffers || storedKeyDiffers)) {
      try {
        await sub.unsubscribe();
      } catch {
        // Ignore unsubscribe error and re-subscribe
      }
      sub = null;
    }

    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey as unknown as BufferSource,
      });
    }

    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      return {
        ok: false,
        subscription: null,
        reason: 'Telefonul nu a generat cheile de notificare push.',
      };
    }

    const cleanSub: PushSubscriptionData = {
      endpoint: json.endpoint,
      expirationTime: json.expirationTime ?? null,
      keys: {
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      },
      updatedAtMs: Date.now(),
      platform: 'android',
    };

    setCachedDevicePushEndpoint(cleanSub.endpoint);
    try {
      localStorage.setItem(VAPID_PUB_STORAGE_KEY, publicKey);
    } catch {
      // Ignore storage write failure
    }

    const subRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        platform: 'android',
        pairCode,
        slot: partnerSlot,
        deviceId: getDeviceClientId(),
        subscription: cleanSub,
      }),
    });
    const subCt = subRes.headers.get('content-type') || '';
    if (!subRes.ok || !subCt.includes('application/json')) {
      return {
        ok: false,
        subscription: cleanSub,
        reason: subCt.includes('text/html')
          ? 'Sesiunea browserului necesită reîmprospătare (reîncarcă pagina).'
          : 'Serverul nu a putut înregistra dispozitivul pentru notificări.',
      };
    }

    if (pairCode) {
      const myKey: 'p1' | 'p2' = partnerSlot === 0 ? 'p1' : 'p2';
      primeRoomPushSubsCache(pairCode, {[myKey]: cleanSub});
      void savePushTokenToFirestore({
        pairCode,
        partnerSlot,
        subscription: cleanSub,
        enabled: true,
        prefs: prefs || DEFAULT_NOTIFICATION_PREFERENCES,
      });
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('noi-doi-push-sub', {detail: cleanSub}));
    }

    return {ok: true, subscription: cleanSub};
  } catch (err: unknown) {
    return {
      ok: false,
      subscription: null,
      reason:
        err instanceof Error
          ? err.message
          : 'Nu am putut activa serviciul Push pe acest telefon.',
    };
  }
}

export async function unsubscribeAppNotifications(
  pairCode: string,
  partnerSlot: 0 | 1
): Promise<boolean> {
  const deviceId = getDeviceClientId();
  let endpointToRemove = getCachedDevicePushEndpoint();
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg =
        (await navigator.serviceWorker.getRegistration('/')) ||
        (await navigator.serviceWorker.getRegistration());
      if (reg?.pushManager) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          endpointToRemove = sub.endpoint || endpointToRemove;
          await sub.unsubscribe().catch(() => false);
        }
      }
    }
  } catch {
    // Ignore local PushManager unsubscribe failures and continue server cleanup
  }

  setCachedDevicePushEndpoint('');

  try {
    await fetch('/api/push/unsubscribe', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      keepalive: true,
      body: JSON.stringify({
        pairCode,
        slot: partnerSlot,
        deviceId,
        endpoint: endpointToRemove,
      }),
    });
  } catch {
    // Ignore network error during unsubscribe
  }

  if (pairCode) {
    await Promise.allSettled([
      deletePushTokenFromFirestore(pairCode),
      clearMyPushSubFromProfileMeta(pairCode, partnerSlot, endpointToRemove),
    ]);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('noi-doi-push-unsub'));
  }

  return true;
}

export async function syncPushScheduleToServer(opts: {
  pairCode: string;
  partnerSlot: 0 | 1;
  enabled: boolean;
  prefs: NotificationPreferences;
  subscription?: PushSubscriptionData | null;
  eveningCountdown?: EveningCountdown;
  calendarEvents?: CalendarEveningEvent[];
  specialDates?: SpecialDatesConfig;
  dailyRoulette?: {
    enabled: boolean;
    morningTime: string;
  };
  vacationTrips?: Array<{
    id: string;
    destination: string;
    departureDate: string;
    teaserDays: number;
    enabled: boolean;
  }>;
}): Promise<boolean> {
  if (!isAndroidDevice()) {
    return false;
  }
  const deviceId = getDeviceClientId();
  const cleanCalendar = (opts.calendarEvents || [])
    .filter((ev) => ev.reminderEnabled)
    .slice(0, 40)
    .map((ev) => ({
      id: ev.id,
      date: ev.date,
      time: ev.time,
      reminderEnabled: Boolean(ev.reminderEnabled),
    }));
  const cleanTrips = (opts.vacationTrips || [])
    .filter((t) => t.enabled && t.departureDate)
    .slice(0, 12)
    .map((t) => ({
      id: t.id,
      destination: t.destination.slice(0, 60),
      departureDate: t.departureDate.slice(0, 10),
      teaserDays: Math.min(14, Math.max(1, Number(t.teaserDays) || 7)),
      enabled: Boolean(t.enabled),
    }));

  try {
    const res = await fetch('/api/push/schedule', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      keepalive: true,
      body: JSON.stringify({
        platform: 'android',
        deviceId,
        pairCode: opts.pairCode,
        slot: opts.partnerSlot,
        enabled: opts.enabled,
        prefs: opts.prefs,
        subscription: opts.subscription ?? undefined,
        eveningCountdown: opts.eveningCountdown
          ? {
              enabled: Boolean(opts.eveningCountdown.enabled),
              targetTime: opts.eveningCountdown.targetTime,
              targetTimestamp: opts.eveningCountdown.targetTimestamp,
            }
          : undefined,
        calendarEvents: cleanCalendar,
        specialDates: opts.specialDates || undefined,
        dailyRoulette: opts.dailyRoulette || undefined,
        vacationTrips: cleanTrips,
      }),
    });
    if (opts.pairCode && opts.enabled) {
      void savePushTokenToFirestore({
        pairCode: opts.pairCode,
        partnerSlot: opts.partnerSlot,
        subscription: opts.subscription,
        enabled: opts.enabled,
        prefs: opts.prefs,
      });
    }
    return res.ok;
  } catch {
    return false;
  }
}

export interface SendPartnerPushResult {
  ok: boolean;
  sent: number;
  failed: number;
  expired: number;
  vapidMismatch: boolean;
  usedFallback: boolean;
  totalTargets: number;
  expiredEndpoints?: string[];
  errors: string[];
}

async function postNotifyRequest(body: Record<string, unknown>): Promise<SendPartnerPushResult> {
  try {
    const res = await fetch('/api/push/notify', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      keepalive: true,
      body: JSON.stringify(body),
    });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('application/json')) {
      return {
        ok: false,
        sent: 0,
        failed: 0,
        expired: 0,
        vapidMismatch: false,
        usedFallback: false,
        totalTargets: 0,
        errors: [ct.includes('text/html') ? 'Sesiune expirată (HTML)' : `HTTP ${res.status}`],
      };
    }
    const data = (await res.json()) as Partial<SendPartnerPushResult>;
    return {
      ok: Boolean(data.ok),
      sent: Number(data.sent) || 0,
      failed: Number(data.failed) || 0,
      expired: Number(data.expired) || 0,
      vapidMismatch: Boolean(data.vapidMismatch),
      usedFallback: Boolean(data.usedFallback),
      totalTargets: Number(data.totalTargets) || 0,
      expiredEndpoints: Array.isArray(data.expiredEndpoints) ? data.expiredEndpoints : undefined,
      errors: Array.isArray(data.errors) ? data.errors : [],
    };
  } catch (err: unknown) {
    return {
      ok: false,
      sent: 0,
      failed: 0,
      expired: 0,
      vapidMismatch: false,
      usedFallback: false,
      totalTargets: 0,
      errors: [err instanceof Error ? err.message : 'Eroare de rețea'],
    };
  }
}

function collectCandidateSubscriptions(
  targetSlot: 0 | 1,
  explicitSub: PushSubscriptionData | null | undefined,
  roomSubs: CachedRoomPushEntry['pushSubs'] | undefined,
  isTest: boolean
): PushSubscriptionData[] {
  const targetKey: 'p1' | 'p2' = targetSlot === 0 ? 'p1' : 'p2';
  const targetExtraKey: 'p1Extra' | 'p2Extra' =
    targetSlot === 0 ? 'p1Extra' : 'p2Extra';
  const myEndpoint = getCachedDevicePushEndpoint();

  const rawList: Array<PushSubscriptionData | null | undefined> = [
    explicitSub,
    roomSubs?.[targetKey],
    roomSubs?.[targetExtraKey],
  ];

  const byEndpoint = new Map<string, PushSubscriptionData>();
  for (const sub of rawList) {
    if (!sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) continue;
    if (sub.platform && sub.platform !== 'android') continue;
    if (/web\.push\.apple\.com|notify\.windows\.com/i.test(sub.endpoint)) {
      continue;
    }
    if (!isTest && myEndpoint && sub.endpoint === myEndpoint) {
      continue;
    }
    if (!byEndpoint.has(sub.endpoint)) {
      byEndpoint.set(sub.endpoint, sub);
    }
  }
  return Array.from(byEndpoint.values());
}

export async function sendPartnerWebPush(opts: {
  pairCode: string;
  targetSlot: 0 | 1;
  partnerSubscription?: PushSubscriptionData | null;
  title: string;
  body: string;
  tag?: string;
  url?: string;
  notifType?: NotificationTypeKey;
  isTest?: boolean;
}): Promise<SendPartnerPushResult> {
  const isTest = Boolean(opts.isTest);
  const myDeviceId = getDeviceClientId();
  const myEndpoint = getCachedDevicePushEndpoint();
  let cachedEntry = opts.pairCode ? roomPushSubsCache.get(opts.pairCode) : undefined;
  let candidates = collectCandidateSubscriptions(
    opts.targetSlot,
    opts.partnerSubscription,
    cachedEntry?.pushSubs,
    isTest
  );

  // Only block on Firestore before sending if we have ZERO candidate endpoints locally.
  // When candidates already exist, fire keepalive POST immediately so screen-lock/exit doesn't cancel it.
  if (!isTest && opts.pairCode && candidates.length === 0) {
    try {
      const meta = await fetchRoomProfileSlotMeta(opts.pairCode);
      if (meta?.pushSubs) {
        primeRoomPushSubsCache(opts.pairCode, meta.pushSubs);
        cachedEntry = roomPushSubsCache.get(opts.pairCode);
        candidates = collectCandidateSubscriptions(
          opts.targetSlot,
          opts.partnerSubscription,
          cachedEntry?.pushSubs,
          false
        );
      }
    } catch {
      // Proceed with whatever candidates we have
    }
  }

  const baseBody = {
    pairCode: opts.pairCode,
    targetSlot: opts.targetSlot,
    subscription: candidates[0] ?? undefined,
    subscriptions: candidates,
    senderEndpoint: myEndpoint || undefined,
    senderDeviceId: myDeviceId,
    title: opts.title,
    body: opts.body,
    tag: opts.tag,
    url: opts.url || '/',
    notifType: opts.notifType || 'partnerActivity',
    isTest,
  };

  const firstRes = await postNotifyRequest(baseBody);
  if (firstRes.expiredEndpoints?.length && opts.pairCode && cachedEntry) {
    const dead = new Set(firstRes.expiredEndpoints);
    const cleaned = {...cachedEntry.pushSubs};
    for (const k of ['p1', 'p2', 'p1Extra', 'p2Extra'] as const) {
      if (cleaned[k]?.endpoint && dead.has(cleaned[k]!.endpoint)) {
        delete cleaned[k];
      }
    }
    roomPushSubsCache.set(opts.pairCode, {
      pushSubs: cleaned,
      fetchedAt: cachedEntry.fetchedAt,
    });
  }
  const cacheStale = !cachedEntry || Date.now() - cachedEntry.fetchedAt > 30000;
  if (isTest || !opts.pairCode || (firstRes.sent > 0 && !cacheStale)) {
    return firstRes;
  }

  // Self-heal retry / background cache refresh: check Firestore for newer endpoints not yet tried
  if (firstRes.sent === 0 || cacheStale) {
    try {
      const meta = await fetchRoomProfileSlotMeta(opts.pairCode);
      if (meta?.pushSubs) {
        primeRoomPushSubsCache(opts.pairCode, meta.pushSubs);
        const tried = new Set(candidates.map((c) => c.endpoint));
        const freshCandidates = collectCandidateSubscriptions(
          opts.targetSlot,
          undefined,
          meta.pushSubs,
          false
        ).filter((sub) => !tried.has(sub.endpoint));

        if (freshCandidates.length > 0) {
          const retryRes = await postNotifyRequest({
            ...baseBody,
            subscription: freshCandidates[0],
            subscriptions: freshCandidates,
          });
          if (retryRes.sent > 0 || (firstRes.sent === 0 && retryRes.totalTargets > 0)) {
            return {
              ...retryRes,
              sent: firstRes.sent + retryRes.sent,
              failed: firstRes.failed + retryRes.failed,
            };
          }
        }
      }
    } catch {
      // Return initial result if cloud fallback fails
    }
  }

  return firstRes;
}

export async function showAppNotification(
  title: string,
  body: string,
  tag?: string,
  opts?: {
    url?: string;
    notifType?: NotificationTypeKey;
    prefs?: NotificationPreferences | null;
    ignoreQuietHours?: boolean;
  }
): Promise<boolean> {
  if (!isAndroidDevice()) {
    return false;
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return false;
  }
  if (Notification.permission !== 'granted') {
    return false;
  }
  if (
    opts?.prefs &&
    opts.notifType &&
    opts.prefs.types?.[opts.notifType] === false
  ) {
    return false;
  }
  if (!opts?.ignoreQuietHours && isWithinQuietHours(opts?.prefs)) {
    return false;
  }

  const formatted = formatNotificationForDisplay(opts?.prefs, {
    title,
    body,
    notifType: opts?.notifType,
  });

  const options: NotificationOptions & {
    renotify?: boolean;
    vibrate?: number[];
    data?: Record<string, unknown>;
  } = {
    body: formatted.body,
    icon: formatted.icon,
    badge: formatted.badge,
    tag: tag || `noi-doi-${Date.now()}`,
    renotify: true,
    vibrate: [160, 70, 160],
    data: {url: opts?.url || '/'},
  };

  // Android Chrome & installed PWAs require ServiceWorkerRegistration.showNotification
  const reg = await getActiveSwRegistration();
  if (reg && typeof reg.showNotification === 'function') {
    try {
      await reg.showNotification(formatted.title, options);
      return true;
    } catch {
      // Fallback to direct Notification constructor below (desktop browsers)
    }
  }

  try {
    new Notification(formatted.title, options);
    return true;
  } catch {
    return false;
  }
}

export function getNotificationSettingsGuide(info: NotificationSupportInfo): {
  headline: string;
  steps: string[];
} {
  if (!info.isAndroid) {
    return {
      headline: 'Notificările sunt activate exclusiv pe telefon Android',
      steps: [
        'Această aplicație este configurată să trimită și să afișeze notificări doar pe telefoane Android.',
        'Deschide aplicația pe telefonul tău Android (în Google Chrome sau ca aplicație instalată pe ecran), asigură-te că nu ai activat „Site desktop” în Chrome și apasă „Activează notificările”.',
      ],
    };
  }
  if (info.inIframe) {
    return {
      headline: 'Aplicația rulează într-o fereastră încorporată (preview)',
      steps: [
        'Browserele blochează cererea de notificări în interiorul ferestrelor încorporate.',
        'Apasă butonul „Deschide aplicația direct în browser” de mai jos, apoi apasă „Activează notificările”.',
      ],
    };
  }
  if (info.isStandalone) {
    return {
      headline: 'Pornește notificările din Setările aplicației pe Android',
      steps: [
        '1. Apasă lung pe iconița „Noi Doi” de pe ecranul telefonului → alege „Informații aplicație” (ⓘ).',
        '2. Intră la „Notificări” și activează comutatorul (Permite notificările).',
        '3. Dacă există „Setări suplimentare în aplicație” / Chrome: verifică să fie permise și pentru site.',
        '4. Revino în aplicație — starea se va actualiza automat la „Active”.',
      ],
    };
  }
  return {
    headline: 'Pornește notificările din Setările Chrome pe Android',
    steps: [
      '1. Apasă pe iconița de lacăt / reglaj din stânga adresei (sus).',
      '2. Intră la „Permisiuni” → „Notificări” și selectează „Permite”.',
      '3. Sau deschide Chrome → ⋮ → Setări → Setări site → Notificări și mută site-ul pe „Permis”.',
      '4. Revino aici — notificările se vor activa automat.',
    ],
  };
}

export async function requestAppNotifications(): Promise<RequestNotificationResult> {
  const info = getNotificationSupportInfo();

  if (!info.isAndroid) {
    return {
      permission: 'unsupported',
      needsSystemSettings: false,
      message:
        'Notificările sunt disponibile exclusiv pe telefon Android. Deschide aplicația pe telefonul Android în Google Chrome.',
    };
  }

  if (!info.supported) {
    return {
      permission: 'unsupported',
      needsSystemSettings: true,
      message:
        'Browserul curent nu permite notificări web. Deschide aplicația în Google Chrome pe telefonul Android (sau instaleaz-o ca aplicație pe ecran).',
    };
  }

  if (Notification.permission === 'denied') {
    return {
      permission: 'denied',
      needsSystemSettings: true,
      message: info.inIframe
        ? 'Fereastra curentă blochează notificările. Deschide aplicația direct în browser pentru a porni alertele.'
        : 'Notificările sunt blocate în setările browserului/telefonului. Urmează pașii de mai jos pentru a le permite, apoi revino aici.',
    };
  }

  let result: NotificationPermission = Notification.permission;
  try {
    // Call Notification.requestPermission synchronously within the user click gesture
    result = await new Promise<NotificationPermission>((resolve) => {
      let settled = false;
      const done = (perm: NotificationPermission) => {
        if (settled) return;
        settled = true;
        resolve(perm);
      };
      const fallbackTimer = window.setTimeout(() => {
        done(Notification.permission);
      }, 10000);

      try {
        const maybePromise = Notification.requestPermission((perm) => {
          window.clearTimeout(fallbackTimer);
          done(perm);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise
            .then((perm) => {
              window.clearTimeout(fallbackTimer);
              done(perm);
            })
            .catch(() => {
              window.clearTimeout(fallbackTimer);
              done(Notification.permission);
            });
        }
      } catch {
        window.clearTimeout(fallbackTimer);
        done(Notification.permission);
      }
    });
  } catch {
    result = Notification.permission;
  }

  if (result === 'granted') {
    await showAppNotification(
      'Noi Doi · Notificările sunt active',
      'Vei primi pe telefon alerte pentru mesaje, provocări, cupoane și activitatea partenerului.',
      'noi-doi-activated'
    );
    return {
      permission: 'granted',
      needsSystemSettings: false,
      message:
        'Notificările sunt activate! Tocmai ți-am trimis o notificare de confirmare pe telefon.',
    };
  }

  if (result === 'denied') {
    return {
      permission: 'denied',
      needsSystemSettings: true,
      message: info.inIframe
        ? 'Previzualizarea încorporată blochează notificările. Deschide aplicația direct în browser/PWA.'
        : 'Permisiunea a fost blocată. Urmează pașii rapizi de mai jos ca să pornești notificările din setările browserului/telefonului.',
    };
  }

  return {
    permission: 'default',
    needsSystemSettings: info.inIframe,
    message: info.inIframe
      ? 'Previzualizarea încorporată nu a afișat fereastra de permisiune. Deschide aplicația direct în browser.'
      : 'Fereastra de permisiune a fost închisă fără confirmare. Apasă din nou „Activează notificările” și alege „Permite”.',
  };
}
