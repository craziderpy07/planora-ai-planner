# Planora — AI Student & Personal Planner

Planora is a web planner for organizing assignments, personal tasks, and events. It includes a dashboard, calendar, weekly availability, Gemini AI planning advice, a focus timer, and optional Google Calendar synchronization. It uses Node.js, Express, Neon PostgreSQL, and Socket.IO.

## Getting started

1. Install Node.js 20 or newer and run `npm install`.
2. Copy `.env.example` to `.env` and set your Neon `DATABASE_URL` and a random `JWT_SECRET` of at least 32 characters. Keep credentials private.
3. For a new database, run the SQL files in Neon SQL Editor in this order: `schema.sql`, `upgrade.sql`, `latest_features.sql`, `google_calendar_sync.sql`, `idle_sessions.sql`. For an existing database, apply only missing migrations.
4. Run `npm start` and open http://localhost:3000.
5. Register or sign in, add tasks and events, set weekly availability in Settings, and use the dashboard and calendar to track progress. Restore deleted items from Recently Deleted.

## Optional integrations

- **Gemini:** Set `GEMINI_API_KEY` and a supported `GEMINI_MODEL` to enable AI task breakdowns and scheduling advice.
- **Google Calendar:** Enable the Calendar API in Google Cloud, create a web OAuth client with redirect URI `http://localhost:3000/api/calendar/callback`, configure the consent screen and test users, and fill in the Google variables in `.env`. Use a strong random `CALENDAR_TOKEN_KEY` (retain the existing key for existing connections). Connect from Settings and use Retry to export existing items. Synchronization is one-way from Planora; the server must remain running. Disconnecting leaves exported Google events intact and reconnecting may create duplicates.

Run `npm test` to execute the automated tests. Never commit `.env` or API credentials.
