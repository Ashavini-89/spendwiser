// STEP 1: Go to Firebase Console > Project Settings > Your apps > Web app (</>)
// STEP 2: Copy YOUR config object and paste it below, replacing the placeholder.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";


// 👇 REPLACE THIS with the config Firebase gives you 👇

const firebaseConfig = {
  apiKey: "AIzaSyDJl0qSBlHWdSF9TVXaN2ekqU5OWR7sE4I",
  authDomain: "expense-project-a147a.firebaseapp.com",
  projectId: "expense-project-a147a",
  storageBucket: "expense-project-a147a.firebasestorage.app",
  messagingSenderId: "868672826135",
  appId: "1:868672826135:web:64e21ae258c6edf283a552"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
