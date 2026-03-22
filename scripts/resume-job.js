const admin = require('firebase-admin');
const path = require('path');
const serviceAccountPath = path.resolve(__dirname, '../firebase-applet-config.json');

try {
  const serviceAccount = require(serviceAccountPath);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
} catch (error) {
  console.error('Failed to load firebase-applet-config.json. Ensure it exists in the root directory.');
  process.exit(1);
}

const firestore = admin.firestore();

// Target job specifically mentioned
const targetJobId = '17741768336110';

async function resume(jobId) {
  console.log(`Fetching chunks for job ${jobId}...`);
  const chunks = await firestore.collection('jobs').doc(jobId).collection('chunks').where('status', 'in', ['failed', 'pending']).get();
  
  if (chunks.empty) {
    console.log('No failed/pending chunks found.');
    return;
  }
  
  const batch = firestore.batch();
  batch.update(firestore.collection('jobs').doc(jobId), { 
    status: 'transcribing', 
    updatedAt: admin.firestore.FieldValue.serverTimestamp() 
  });
  
  chunks.docs.forEach(doc => {
    batch.update(doc.ref, {
      status: 'pending',
      retryCount: 0,
      error: admin.firestore.FieldValue.delete(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  });
  
  await batch.commit();
  console.log(`Job resumed successfully! Cloud tasks have been re-enqueued for ${chunks.size} chunks.`);
}

resume(targetJobId).catch(console.error).finally(() => process.exit(0));