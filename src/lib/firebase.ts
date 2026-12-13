import {initializeApp} from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  setPersistence,
  signInAnonymously,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  User,
} from 'firebase/auth';
import {
  doc,
  Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

function createFirestore(): Firestore {
  try {
    return initializeFirestore(
      app,
      {experimentalAutoDetectLongPolling: true},
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = createFirestore();
export const auth = getAuth(app);

void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Ignore if browser falls back to session/memory persistence
});

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

export function isInsideIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function isEmbeddedInAppBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /FBAN|FBAV|Instagram|Line\/|MicroMessenger|WhatsApp|Snapchat|TikTok|wv\)/i.test(
    ua
  );
}

let redirectInitPromise: Promise<User | null> | null = null;

export function completeGoogleRedirectIfAny(): Promise<User | null> {
  if (!redirectInitPromise) {
    redirectInitPromise = getRedirectResult(auth)
      .then((res) => res?.user ?? null)
      .catch((err) => {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as {code?: string}).code || '')
            : '';
        if (
          code.includes('no-auth-event') ||
          code.includes('redirect-cancelled-by-user')
        ) {
          return null;
        }
        throw err;
      });
  }
  return redirectInitPromise;
}

export async function signInWithGoogle(): Promise<User | null> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({prompt: 'select_account'});

  try {
    const result = await signInWithPopup(auth, provider);
    return result.user;
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as {code?: string}).code || '')
        : '';

    if (code.includes('cancelled-popup-request') && auth.currentUser) {
      return auth.currentUser;
    }

    // Outside iframes (e.g. Android Chrome / installed PWA), fall back to redirect if popup is blocked
    const shouldRedirect =
      !isInsideIframe() &&
      (code.includes('popup-blocked') ||
        code.includes('operation-not-supported-in-this-environment'));

    if (shouldRedirect) {
      await signInWithRedirect(auth, provider);
      return null;
    }

    throw err;
  }
}

export function formatFirebaseAuthError(err: unknown): {
  message: string;
  canOpenDirect: boolean;
  suggestAnon: boolean;
} {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as {code?: string}).code || '')
      : '';
  const raw = err instanceof Error ? err.message : String(err || '');
  const inIframe = isInsideIframe();
  const inWebView = isEmbeddedInAppBrowser();

  if (inWebView) {
    return {
      message:
        'Google blochează logarea în browserul integrat din aplicații (WhatsApp / Instagram / Facebook). Deschide aplicația direct în Google Chrome.',
      canOpenDirect: true,
      suggestAnon: false,
    };
  }
  if (code.includes('unauthorized-domain')) {
    const host =
      typeof window !== 'undefined' ? window.location.hostname : 'acest domeniu';
    return {
      message: `Domeniul „${host}” nu este autorizat încă în Firebase Authentication (Authorized domains).`,
      canOpenDirect: inIframe,
      suggestAnon: false,
    };
  }
  if (code.includes('popup-blocked')) {
    return {
      message: inIframe
        ? 'Fereastra pop-up pentru Google a fost blocată de preview-ul încorporat. Deschide aplicația direct în browser (Chrome) și apasă din nou „Conectare cu Google”.'
        : 'Browserul a blocat fereastra de logare Google. Permite ferestrele pop-up pentru acest site sau încearcă din nou.',
      canOpenDirect: inIframe,
      suggestAnon: false,
    };
  }
  if (
    code.includes('popup-closed-by-user') ||
    code.includes('cancelled-popup-request')
  ) {
    return {
      message:
        'Fereastra de conectare Google a fost închisă înainte de finalizare. Încearcă din nou și selectează contul Google.',
      canOpenDirect: false,
      suggestAnon: false,
    };
  }
  if (code.includes('operation-not-allowed')) {
    return {
      message:
        'Conectarea cu Google nu este activată în Firebase Authentication pentru acest proiect.',
      canOpenDirect: false,
      suggestAnon: true,
    };
  }
  if (code.includes('network-request-failed')) {
    return {
      message:
        'Conexiunea la internet sau la Google a fost întreruptă. Verifică rețeaua și încearcă din nou.',
      canOpenDirect: false,
      suggestAnon: false,
    };
  }
  if (code.includes('web-storage-unsupported')) {
    return {
      message:
        'Browserul blochează stocarea locală sau cookie-urile terțe necesare pentru Google Sign-In. Deschide aplicația direct în Chrome (nu Incognito cu cookie-uri blocate).',
      canOpenDirect: inIframe,
      suggestAnon: false,
    };
  }
  return {
    message: raw || 'Eroare la conectarea cu Google. Încearcă din nou.',
    canOpenDirect: inIframe,
    suggestAnon: false,
  };
}

export async function signInAnonymouslySafe(): Promise<User> {
  const result = await signInAnonymously(auth);
  return result.user;
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}
