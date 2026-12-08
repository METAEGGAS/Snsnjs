'use strict';
/* Merge the two exports below into the existing Firebase Functions entry point (CommonJS).
 * Requires firebase-admin and firebase-functions. Deploy only these two functions:
 * firebase deploy --only functions:qxSdarhRecord,functions:qxSdarhRead
 * Keep sdarh and all its nested documents inaccessible directly to Firebase clients.
 * Verify no recursive Security Rules grant client access to sdarh, or allow a client
 * to fabricate or change an official (non-simulated) real settlement. Only a trusted
 * settlement service must be able to create official real settlements in TradesـExpired.
 * This projection starts with settlements created after the trigger is deployed.
 */
const {createHash} = require('node:crypto');
const {getApps, initializeApp} = require('firebase-admin/app');
const {getFirestore, FieldValue, FieldPath} = require('firebase-admin/firestore');
const {onDocumentCreated} = require('firebase-functions/v2/firestore');
const {onCall, HttpsError} = require('firebase-functions/v2/https');
if (!getApps().length) initializeApp();
const store = getFirestore();
const REGION = 'us-central1';
const DAY = 86400000, OFFSET = 10800000; // Türkiye: UTC+03, year-round.
function turkeyDay(ms) {
  const midnight = Math.floor((ms + OFFSET) / DAY) * DAY;
  return {key:new Date(midnight).toISOString().slice(0, 10), resetAt:midnight - OFFSET + DAY};
}
const accounts = day => store.collection('sdarh').doc(day).collection('accounts');
const validCount = n => Number.isSafeInteger(n) && n >= 0;
function displayName(name) {
  if (typeof name !== 'string') return 'متداول';
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  // Do not publish an email address even if used as a Firebase display name.
  return cleaned && !cleaned.includes('@') ? Array.from(cleaned).slice(0, 60).join('') : 'متداول';
}

exports.qxSdarhRecord = onDocumentCreated({
  document:'users/{uid}/TradesـExpired/{tradeId}', region:REGION, retry:true
}, async event => {
  const snap = event.data, trade = snap?.data();
  if (!trade || trade.status !== 'inactive' || trade.account !== 'real' || trade.simulation === true || trade.development === true || trade.executionMode === 'qx-development-v1') return;
  const net = Math.round(trade.pl * 100);
  if (typeof trade.pl !== 'number' || !Number.isSafeInteger(net) || Math.abs(trade.pl - net/100) > 1e-7) return;
  // Firestore creation time is trusted and stable across trigger retries and late delivery.
  const committed = snap.createTime?.toMillis();
  if (!Number.isFinite(committed)) return;
  const {uid, tradeId} = event.params;
  const rank = accounts(turkeyDay(committed).key).doc(createHash('sha256').update(uid).digest('hex'));
  const receipt = rank.collection('receipts').doc(tradeId);
  const profile = store.collection('users').doc(uid);
  await store.runTransaction(async tx => {
    if ((await tx.get(receipt)).exists) return;
    const [previous, user] = await tx.getAll(rank, profile);
    const old = previous.data() || {netProfitCents:0, trades:0, successful:0};
    const netProfitCents = old.netProfitCents + net;
    if (!Number.isSafeInteger(netProfitCents) || !validCount(old.trades + 1) || !validCount(old.successful)) throw new Error('Invalid ranking totals');
    tx.set(rank, {netProfitCents, trades:old.trades + 1, successful:old.successful + (net > 0 ? 1 : 0), name:displayName(user.data()?.name), updatedAt:FieldValue.serverTimestamp()});
    tx.create(receipt, {countedAt:FieldValue.serverTimestamp()});
  });
});

const PAGE = 200;
exports.qxSdarhRead = onCall({region:REGION}, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in to view rankings.');
  const started = turkeyDay(Date.now());
  const cursor = req.data?.cursor;
  const payload = (rows, next) => ({...started, now:Date.now(), rows, next});
  if (cursor && cursor.day !== started.key) return payload([], null);
  let query = accounts(started.key).where('netProfitCents', '>=', 15000)
    .orderBy('netProfitCents', 'desc').orderBy(FieldPath.documentId(), 'desc');
  if (cursor) {
    if (!Number.isSafeInteger(cursor.net) || cursor.net < 15000 || typeof cursor.id !== 'string' || !/^[^/]{1,128}$/.test(cursor.id) || /^\.{1,2}$/.test(cursor.id)) throw new HttpsError('invalid-argument', 'Invalid ranking cursor.');
    query = query.startAfter(cursor.net, cursor.id);
  }
  const page = await query.limit(PAGE + 1).get();
  const docs = page.docs.slice(0, PAGE);
  const rows = docs.map(doc => {
    const row = doc.data();
    if (!Number.isSafeInteger(row.netProfitCents) || row.netProfitCents < 15000 || !validCount(row.trades) || !validCount(row.successful) || row.successful > row.trades) return null;
    return {name:displayName(row.name), net:row.netProfitCents, trades:row.trades, successful:row.successful, key:doc.id};
  }).filter(Boolean);
  const last = docs.at(-1);
  return payload(rows, page.size > PAGE ? {day:started.key, net:last.get('netProfitCents'), id:last.id} : null);
});
