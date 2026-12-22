# iidk.online
Code for https://iidk.online
Used for ii's Stupid Menu and other Goldentrophy Software services

## Deploy

Run `npm install`, then `node index.js`. Copy `.env.example` to `.env` and fill it in.
API: PORT / Frontend (static pages in `public/`): PORT+1. Admin dashboard: first free port above that (private-network clients only, or `ADMIN_PUBLIC_HOST` behind the tunnel with a TOTP second factor, login written to `admin-credentials.txt` on first launch). Unknown API paths fall back to files in `public/`.

## Privacy

The full privacy policy is at https://iidk.online/policy. The backend described here does not receive voice audio or transcripts. Optional menu mods (Voice Captions, Profanity Reporter and Profanity Muter) run speech recognition locally with QuickVosk, and the profanity mods send the transcribed text of nearby players' speech to vector.profanity.dev for scoring.
