# UA Office Feedback and Satisfaction System

Node.js server with a database. No npm packages to install.

* Students create an account, log in, rate an office (1-5), answer 5 questions, add an optional comment.
* The server calculates the average and classifies it (Excellent / Very Satisfactory / Satisfactory / Needs Improvement / Poor).
* Every feedback record is encrypted with **AES-256-GCM** before it is saved. Feedback is not linked to the student account.
* Administrators log in to see the summary per office, details, comments, and can download the data as CSV (Excel) or JSON.
* Passwords are stored as scrypt hashes. Admin sessions last 2 hours.
* Storage: **Turso** (free hosted database, keeps your data) when configured, otherwise a local file.

## Run it on your computer (no Turso needed)
1. Install Node.js 22.13 or newer (nodejs.org).
2. In a terminal in this folder: `npm start`
3. Open http://localhost:3000
4. The first start prints the first administrator's username and password (shown once).
   To choose your own, set `ADMIN_USERNAME` and `ADMIN_PASSWORD` before starting.

## Put it online: Turso + GitHub + Render (all free)

### Part 1 - Create the Turso database
1. Go to **turso.tech** and sign up (you can use your GitHub account).
2. In the dashboard, create a database. Name it `ua-feedback` and pick the region closest to you.
3. Open the database and copy its **URL**. It looks like `libsql://ua-feedback-yourname.turso.io`.
4. Create a **database token** (look for "Generate token" or "Create token" on the database page). Copy it.
   The token is shown only once, so paste both values somewhere safe.
   (Menus on turso.tech change now and then; you only need the URL and a token.)

### Part 2 - Upload the code to GitHub
1. github.com/new -> name `ua-feedback` -> Create repository -> "uploading an existing file".
2. Drag in `server.js`, `package.json`, `README.md` and the whole `public` folder. Commit.

### Part 3 - Deploy on Render
1. render.com -> sign in with GitHub -> New + -> Web Service -> pick the `ua-feedback` repository.
2. Runtime: Node. Build Command: `npm install`. Start Command: `npm start`. Instance type: Free.
3. Add these environment variables:

   | Name | Value |
   |------|-------|
   | `NODE_VERSION` | `22` |
   | `TURSO_DATABASE_URL` | the URL from Part 1 |
   | `TURSO_AUTH_TOKEN` | the token from Part 1 |
   | `FEEDBACK_KEY` | a long random phrase (20+ characters). **Keep a copy.** Without it, saved feedback cannot be decrypted. |
   | `ADMIN_USERNAME` | the admin username you want |
   | `ADMIN_PASSWORD` | a strong password, at least 8 characters |

4. Click Create Web Service. When the log says `Storage: Turso database ...` and then `running on port`, open your
   `https://....onrender.com` address. The QR code card at the bottom of the page shows that address.

### Notes
* The Render free service still goes to sleep after about 15 minutes without visitors. The first visit afterwards takes
  up to a minute to wake it. Your data is safe because it lives in Turso, not on Render.
* Everyone is logged out when the service restarts. Accounts and feedback are kept.
* If the app fails to start, the Render log says why (for example "check TURSO_AUTH_TOKEN").
* Keep `FEEDBACK_KEY` the same forever. If you change it, old feedback cannot be read.
* The admin page has two downloads that work on any phone, tablet or PC:
  * **Download for Excel (.csv)** opens in Excel, Google Sheets, Numbers or LibreOffice.
  * **Download backup (.json)** is a complete copy of all feedback (decrypted), for safekeeping.
  Treat both files as private, because they contain the comments in readable form.
* Administrator accounts are created by the site owner: the first from `ADMIN_USERNAME` / `ADMIN_PASSWORD`,
  more from the "Add admin" button on the admin page.

## Files
* `server.js` - the whole backend (API, database, encryption, login)
* `public/` - the website: `index.html`, `style.css`, `app.js`, `qr.js`, app icons, `manifest.webmanifest`, `sw.js`
* `data/` - only created when running without Turso; holds `feedback.db` (never upload it to GitHub)
