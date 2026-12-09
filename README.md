# UA Office Feedback and Satisfaction System

Website and installable app. Students sign in with their **UA Google account**, rate an office, facility or
college, and every response is encrypted with **AES-256-GCM**. Administrators see summaries and download data.

## What it does

- **Student sign in with Google.** The server checks the Google token (signature, audience, expiry, verified
  email, and that the account belongs to the UA domain). No student ID, no password, no sign-up page.
- **Offices and colleges.** 7 offices plus 4 schools (SED, SHAS, SOB, STS) with their programs.
- **Standard questions.**
  - Offices: statements adapted from the Philippine ARTA Harmonized Client Satisfaction Measurement (SQD0 to SQD8),
    7 statements plus the overall satisfaction rating (SQD0). The fee statement (SQD5) is left out because most
    offices do not charge fees.
  - Colleges: 6 statements plus an overall rating. Edit `OFFICE_QUESTIONS` and `COLLEGE_QUESTIONS` in `server.js` to change them.
- **Your college and program.** After signing in, the student picks their college and program (for example
  College of Nursing and Pharmacy, Nursing). It is remembered on the device, the student's own college is
  preselected as the thing to rate, and it is saved with the answers (never the name or email) so admins can see
  responses by program. Colleges can still be rated by any student. Edit the `PROGRAMS` list near the top of
  `server.js` to match the official program names.
- **Ratings tab (read-only).** Signed-in students see the count, average and classification of every office and
  college. They cannot edit or delete anything, and comments are never shown to students.
- **Offline mode.** The installed app opens without internet. Responses written offline are stored on the device
  (encrypted there with AES-256-GCM through Web Crypto) and are sent automatically when the internet returns.
- **One response per student, per office, per day.** Enforced with keyed hashes only, so no email is stored.
- **QR code** is inside the student sign-in card.
- **Admin.** Username and password (scrypt). Summary per office and college, comments, CSV and JSON downloads.

## Where AES-256 and the other algorithms are used now

| Where | Algorithm |
| --- | --- |
| Every feedback record in the database | AES-256-GCM (server key from `FEEDBACK_KEY`) |
| Responses queued offline on the phone | AES-256-GCM (random non-exportable key in the browser) |
| One-response-per-day guard and retry safety | HMAC-SHA256 with a key derived from `FEEDBACK_KEY` |
| Student identity | Google ID token, RS256 signature checked against Google's public keys |
| Admin passwords | scrypt with a random salt |
| Session cookies | Random 32-byte token, only its SHA-256 is kept on the server |

## Set up Google sign-in (once)

1. Open https://console.cloud.google.com and create a project.
2. APIs and Services, OAuth consent screen: choose **Internal** if you are inside UA's Google Workspace
   organization, otherwise External. Save.
3. Credentials, Create credentials, **OAuth client ID**, type **Web application**.
4. Authorized JavaScript origins: add your Render address (for example `https://your-app.onrender.com`) and
   `http://localhost:3000` for testing. No redirect URI and no client secret are needed.
5. Copy the **Client ID** and set it as `GOOGLE_CLIENT_ID` on Render.

Set `ALLOWED_EMAIL_DOMAIN` if the university address is not `@ua.edu.ph` (confirm the real student domain).
By default the account must be a managed Google Workspace account of that domain (`REQUIRE_HD`). Set
`REQUIRE_HD=0` only if students use UA email addresses that are not Workspace accounts.

## Environment variables

| Name | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Google OAuth Web client ID (required for student sign in) |
| `ALLOWED_EMAIL_DOMAIN` | UA email domain, default `ua.edu.ph` |
| `REQUIRE_HD` | `0` to allow non-Workspace accounts that end with the domain |
| `FEEDBACK_KEY` | Secret used to derive the AES-256 key. Required with Turso. Never lose it. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | First administrator (password at least 8 characters) |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Hosted database that survives restarts |
| `NODE_VERSION` | `22` on Render |
| `DATA_DIR`, `PORT` | Optional |

## Deploy (GitHub, Render, Turso)

1. Upload `server.js`, `package.json` and the `public/` folder to the **top level** of your GitHub repository
   (replace the old files, and add the new `public/offline.js`).
2. Render: Web Service from the repo. Build `npm install`, Start `npm start`, add the variables above.
3. Turso: create the database and token, put them in the two `TURSO_` variables.
4. Open the Render address, then in Google Cloud add that exact address as an authorized origin.

Run on your own computer: install Node.js 22+, open a terminal in this folder, run `npm start`, open
`http://localhost:3000`. Without `GOOGLE_CLIENT_ID` the sign in button shows a message instead.

## Notes and limits

- Existing deployments keep their old `students` table; it is simply unused now. Old feedback stays readable.
  Responses saved before the latest question change have a different number of answers and are left out of the per-question table (they still count
  in averages).
- Sessions live in memory (a server restart signs everyone out). Students stay signed in up to 7 days.
- Offline: a student must sign in online at least once on that device. A saved response older than 30 days is
  discarded. If a saved response is for an office already rated that day, the server refuses it and the app says so.
- Not yet tested against a real Google account or a real Turso account (tested with a simulated Google key
  server and a simulated Turso protocol).
