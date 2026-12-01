# regGap

Tracks regulatory circulars for a small financial institution: each circular has an impact assessment, owned actions with due dates, a sign-off once every action is done, an evidence export, and deadline reminders by email.

## Run locally

Requires Node.js 20 or newer.

```bash
npm install
cp .env.example .env   # then edit ADMIN_EMAIL, ADMIN_PASSWORD, JWT_SECRET, REMINDER_SECRET
npm start
```

Open http://localhost:3000 and log in with the admin email and password. Without `TURSO_DATABASE_URL`, data is stored in `data/app.db`.

## Hosted database (Turso)

```bash
turso db create reggap
turso db show reggap --url
turso db tokens create reggap
```

Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Tables are created on first start.

## Deadline reminders

`POST /api/reminders/run` emails the owner of every open action that is overdue or due within `REMINDER_WINDOW_DAYS`. It sends at most one reminder per action per day. It requires the header `x-reminder-secret` to match `REMINDER_SECRET`.

Run it once a day from any scheduler, for example:

```bash
curl -X POST https://YOUR-HOST/api/reminders/run -H "x-reminder-secret: YOUR_SECRET"
```

Email needs the `SMTP_*` variables. Without them, reminders are written to the server log only.

## Roles

- New users register and wait for an administrator to approve them.
- Approved users can add and edit circulars, actions and sign-offs.
- Administrators also approve accounts and see the audit log.

## Not yet included

- Automatic fetching of new circulars from CBUAE sources.
- The browser-based gap analysis; it lives in the separate prototype for now.
- Password reset and login rate limiting. Add both before real use.
