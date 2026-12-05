import { Router } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { query } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
const router = Router();

// Check whether the required Google OAuth settings are available.
const configured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI && process.env.CALENDAR_TOKEN_KEY);
const key = () => crypto.createHash('sha256').update(process.env.CALENDAR_TOKEN_KEY).digest();

// Encrypt Google credentials before saving them in the database.
function encrypt(value) {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key(), iv), data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

// Decrypt saved credentials when the server needs to call Google.
function decrypt(value) {
    const b = Buffer.from(value, 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    decipher.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString();
}

// Create the Google authorization URL for the signed-in user.
router.get('/connect', requireAuth, (req, res) => {
    if (!configured())
        return res.status(503).json({
            error: 'Google Calendar OAuth not configured'
        });
    const state = jwt.sign({
        sub: req.user.id, sid: req.sessionId, purpose: 'google-calendar'
    }, process.env.JWT_SECRET, {
        expiresIn: '10m'
    });
    const params = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: process.env.GOOGLE_REDIRECT_URI, response_type: 'code', scope: 'https://www.googleapis.com/auth/calendar.events openid', access_type: 'offline', prompt: 'consent', state
    });
    res.json({
        url: `https://accounts.google.com/o/oauth2/v2/auth?${params}`
    });
});

// Handle the Google authorization response and save the connection.
router.get('/callback', async (req, res) => {
    try {
        if (!configured())
            return res.status(503).send('OAuth not configured');
        const state = jwt.verify(req.query.state, process.env.JWT_SECRET);
        if (state.purpose !== 'google-calendar' || typeof req.query.code !== 'string')
            return res.status(400).send('Invalid callback');
        // Require the original Planora session to remain active during OAuth.
        if (!state.sid || !state.sub)
            return res.status(401).send('Sign in to Planora again');
        const session = await query("SELECT 1 FROM auth_sessions WHERE id=$1 AND user_id=$2 AND last_activity > now()-interval '1 hour'", [state.sid, state.sub]);
        if (!session.rowCount)
            return res.status(401).send('Sign in to Planora again');
        const response = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            }, body: new URLSearchParams({
                code: req.query.code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: process.env.GOOGLE_REDIRECT_URI, grant_type: 'authorization_code'
            })
        });
        const data = await response.json();
        if (!response.ok || !data.refresh_token)
            return res.status(400).send('Google did not return a refresh token');
        const identityResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
            headers: {
                Authorization: `Bearer ${data.access_token}`
            }, signal: AbortSignal.timeout(10000)
        });
        const identity = await identityResponse.json();
        if (!identityResponse.ok || !identity.sub)
            return res.status(400).send('Unable to identify Google account');
        const saved = await query('INSERT INTO calendar_connections(user_id,refresh_token,google_subject) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET refresh_token=$2,google_subject=$3 WHERE calendar_connections.google_subject IS NULL OR calendar_connections.google_subject=$3 RETURNING user_id', [state.sub, encrypt(data.refresh_token), identity.sub]);
        if (!saved.rowCount)
            return res.status(409).send('Disconnect the previous Google account before switching accounts');
        res.redirect((process.env.APP_URL || 'http://localhost:3000') + '/?calendar=connected');
    }
    catch (e) {
        console.error(e.message);
        res.status(400).send('Calendar authorization failed');
    }
});

// Retrieve a usable Google access token and refresh it when needed.
export async function access(userId, dbQuery = query) {
    if (!configured())
        throw new Error('Google Calendar not configured');
    const { rows } = await dbQuery('SELECT refresh_token FROM calendar_connections WHERE user_id=$1', [userId]);
    if (!rows.length)
        return null;
    const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        }, body: new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: decrypt(rows[0].refresh_token), grant_type: 'refresh_token'
        }), signal: AbortSignal.timeout(10000)
    });
    if (!r.ok)
        throw new Error('Google token refresh failed');
    return (await r.json()).access_token;
}

// Queue existing planner items for synchronization.
router.post('/sync', requireAuth, async (req, res, next) => {
    try {
        const id = req.user.id;
        if (!(await query('SELECT 1 FROM calendar_connections WHERE user_id=$1 AND google_subject IS NOT NULL', [id])).rowCount)
            return res.status(409).json({
                error: 'Reconnect Google Calendar first'
            });
        await query(`INSERT INTO google_sync_jobs(user_id,resource_type,resource_id) SELECT user_id,'task',id FROM tasks WHERE user_id=$1 AND deleted_at IS NULL AND due_at IS NOT NULL UNION ALL SELECT user_id,'event',id FROM events WHERE user_id=$1 AND deleted_at IS NULL ON CONFLICT(user_id,resource_type,resource_id) DO UPDATE SET pending=true,attempts=0,next_attempt=NOW(),last_error=NULL`, [id]);
        await query('UPDATE google_sync_jobs SET pending=true,attempts=0,next_attempt=NOW(),last_error=NULL WHERE user_id=$1', [id]);
        res.status(202).json({
            message: 'Calendar synchronization queued'
        });
    }
    catch (e) {
        next(e);
    }
});
router.get('/status', requireAuth, async (req, res, next) => {
    try {
        res.json({
            connected: !!(await query('SELECT 1 FROM calendar_connections WHERE user_id=$1', [req.user.id])).rowCount, syncReady: !!(await query('SELECT 1 FROM calendar_connections WHERE user_id=$1 AND google_subject IS NOT NULL', [req.user.id])).rowCount, configured: configured(), sync: (await query('SELECT COUNT(*) FILTER (WHERE pending)::int AS pending, COUNT(*) FILTER (WHERE pending AND last_error IS NOT NULL)::int AS failed FROM google_sync_jobs WHERE user_id=$1', [req.user.id])).rows[0]
        });
    }
    catch (e) {
        next(e);
    }
});

// Retrieve events from the connected Google Calendar.
router.get('/events', requireAuth, async (req, res) => {
    try {
        const token = await access(req.user.id);
        if (!token)
            return res.status(409).json({
                error: 'Connect Google Calendar first'
            });
        const params = new URLSearchParams({
            timeMin: new Date().toISOString(), maxResults: '100', singleEvents: 'true', orderBy: 'startTime'
        });
        const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
            headers: {
                Authorization: `Bearer ${token}`
            }
        });
        if (!r.ok)
            return res.status(502).json({
                error: 'Google Calendar request failed'
            });
        res.json((await r.json()).items || []);
    }
    catch (e) {
        console.error(e.message);
        res.status(502).json({
            error: 'Calendar unavailable'
        });
    }
});
router.post('/events', requireAuth, async (req, res) => {
    try {
        const { title, start_at, end_at } = req.body || {};
        if (typeof title !== 'string' || !title.trim() || !Number.isFinite(Date.parse(start_at)) || !Number.isFinite(Date.parse(end_at)) || Date.parse(end_at) <= Date.parse(start_at))
            return res.status(400).json({
                error: 'Invalid event'
            });
        const token = await access(req.user.id);
        if (!token)
            return res.status(409).json({
                error: 'Connect Google Calendar first'
            });
        const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
            method: 'POST', headers: {
                Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'
            }, body: JSON.stringify({
                summary: title, start: {
                    dateTime: new Date(start_at).toISOString()
                }, end: {
                    dateTime: new Date(end_at).toISOString()
                }
            })
        });
        if (!r.ok)
            return res.status(502).json({
                error: 'Google Calendar create failed'
            });
        res.status(201).json(await r.json());
    }
    catch (e) {
        console.error(e.message);
        res.status(502).json({
            error: 'Calendar unavailable'
        });
    }
});
router.delete('/disconnect', requireAuth, async (req, res, next) => {
    try {
        await query('DELETE FROM calendar_connections WHERE user_id=$1', [req.user.id]);
        res.status(204).end();
    }
    catch (e) {
        next(e);
    }
});
export default router;
