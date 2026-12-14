import admin from 'firebase-admin';
import dotenv from 'dotenv';

dotenv.config();

const hasFirebaseConfig = !!(
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_PRIVATE_KEY &&
  process.env.FIREBASE_CLIENT_EMAIL
);

let db: admin.firestore.Firestore | null;
let auth: admin.auth.Auth | null;

if (hasFirebaseConfig) {
  try {
    let privateKey = process.env.FIREBASE_PRIVATE_KEY;
    if (privateKey) {
      privateKey = privateKey.replace(/^["']|["']$/g, '');
      privateKey = privateKey.replace(/\\n/g, '\n');
      if (!privateKey.includes('-----BEGIN PRIVATE KEY-----')) {
        throw new Error('Invalid private key format');
      }
    }

    const serviceAccount = {
      type: 'service_account',
      project_id: process.env.FIREBASE_PROJECT_ID,
      private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
      private_key: privateKey,
      client_email: process.env.FIREBASE_CLIENT_EMAIL,
      client_id: process.env.FIREBASE_CLIENT_ID,
      auth_uri: process.env.FIREBASE_AUTH_URI || 'https://accounts.google.com/o/oauth2/auth',
      token_uri: process.env.FIREBASE_TOKEN_URI || 'https://oauth2.googleapis.com/token',
    };

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount as admin.ServiceAccount),
      });
    }

    db = admin.firestore();
    db.settings({
      ignoreUndefinedProperties: true,
      preferRest: true,
    });

    auth = admin.auth();
  } catch (error) {
    console.error('❌ Firebase initialization failed:', error);
    db = null;
    auth = null;
  }
} else {
  console.warn('⚠️  Firebase configuration not found. Some features will be disabled.');
  db = null;
  auth = null;
}

export { db, auth, hasFirebaseConfig };
