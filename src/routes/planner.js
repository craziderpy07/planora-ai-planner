import { generateSchedule } from '../services/aiSchedule.js';
import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
const router = Router();
router.use(requireAuth);
const uuid = x => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x || '');
const date = x => typeof x === 'string' && !Number.isNaN(Date.parse(x));
const categoryOK = x => typeof x === 'string' && x.length > 0 && x.length <= 100 && /^[A-Za-z ]+$/.test(x);
function fail(res) {
    return res.status(400).json({
        error: 'Invalid fields'
    });
}

// Collect planner information for the dashboard.
router.get('/dashboard', async (req, res, next) => {
    try {
        const [tasks, events, focus] = await Promise.all([query('SELECT * FROM tasks WHERE user_id=$1 AND deleted_at IS NULL ORDER BY due_at ASC NULLS LAST', [req.user.id]), query('SELECT * FROM events WHERE user_id=$1 AND deleted_at IS NULL AND end_at>=NOW() ORDER BY start_at LIMIT 30', [req.user.id]), query('SELECT COALESCE(SUM(duration_minutes),0)::int AS minutes FROM pomodoro_sessions WHERE user_id=$1 AND completed=true', [req.user.id])]);
        res.json({
            tasks: tasks.rows, events: events.rows, focus_minutes: focus.rows[0].minutes
        });
    }
    catch (e) {
        next(e);
    }
});

// Return active events belonging to the signed-in user.
router.get('/events', async (req, res, next) => {
    try {
        const { rows } = await query('SELECT * FROM events WHERE user_id=$1 AND deleted_at IS NULL ORDER BY start_at', [req.user.id]);
        res.json(rows);
    }
    catch (e) {
        next(e);
    }
});

// Validate and create a calendar event.
router.post('/events', async (req, res, next) => {
    try {
        const { title, description = '', start_at, end_at, task_id = null, priority = 'medium', category = 'general', completed = false } = req.body || {};
        if (typeof title !== 'string' || !title.trim() || typeof description !== 'string' || !date(start_at) || !date(end_at) || Date.parse(end_at) <= Date.parse(start_at) || !['low', 'medium', 'high'].includes(priority) || !categoryOK(category) || typeof completed !== 'boolean' || task_id !== null && !uuid(task_id))
            return fail(res);
        if (task_id && !(await query('SELECT id FROM tasks WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [task_id, req.user.id])).rowCount)
            return fail(res);
        const { rows } = await query('INSERT INTO events(user_id,title,description,start_at,end_at,task_id,priority,category,completed) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', [req.user.id, title.trim(), description, start_at, end_at, task_id, priority, category, completed]);
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.status(201).json(rows[0]);
    }
    catch (e) {
        next(e);
    }
});
router.patch('/events/:id', async (req, res, next) => {
    try {
        if (!uuid(req.params.id))
            return fail(res);
        const allowed = ['title', 'description', 'start_at', 'end_at', 'priority', 'category', 'completed'];
        const v = Object.fromEntries(allowed.filter(k => Object.hasOwn(req.body || {}, k)).map(k => [k, req.body[k]]));
        if (!Object.keys(v).length)
            return fail(res);
        if (('title' in v && (typeof v.title !== 'string' || !v.title.trim())) || ('description' in v && typeof v.description !== 'string') || ('start_at' in v && !date(v.start_at)) || ('end_at' in v && !date(v.end_at)) || ('priority' in v && !['low', 'medium', 'high'].includes(v.priority)) || ('category' in v && !categoryOK(v.category)) || ('completed' in v && typeof v.completed !== 'boolean'))
            return fail(res);
        const current = (await query('SELECT * FROM events WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [req.params.id, req.user.id])).rows[0];
        if (!current)
            return res.status(404).json({
                error: 'Event not found'
            });
        if (Date.parse(v.end_at || current.end_at) <= Date.parse(v.start_at || current.start_at))
            return fail(res);
        const keys = Object.keys(v);
        const { rows } = await query(`UPDATE events SET ${keys.map((k, i) => `${k}=$${i + 3}`).join(',')} WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL RETURNING *`, [req.params.id, req.user.id, ...keys.map(k => v[k])]);
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.json(rows[0]);
    }
    catch (e) {
        next(e);
    }
});
router.delete('/events/:id', async (req, res, next) => {
    try {
        if (!uuid(req.params.id))
            return fail(res);
        const r = await query('UPDATE events SET deleted_at=NOW() WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL RETURNING id', [req.params.id, req.user.id]);
        if (!r.rowCount)
            return res.status(404).json({
                error: 'Event not found'
            });
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.status(204).end();
    }
    catch (e) {
        next(e);
    }
});

// Collect deleted tasks and events for the Recently Deleted section.
router.get('/trash', async (req, res, next) => {
    try {
        const [t, e] = await Promise.all([query('SELECT id,title,deleted_at FROM tasks WHERE user_id=$1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC', [req.user.id]), query('SELECT id,title,deleted_at FROM events WHERE user_id=$1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC', [req.user.id])]);
        res.json([...t.rows.map(x => ({
                ...x, type: 'task'
            })), ...e.rows.map(x => ({
                ...x, type: 'event'
            }))].sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at)));
    }
    catch (e) {
        next(e);
    }
});

// Restore one or all deleted items for the signed-in user.
router.post('/trash/restore', async (req, res, next) => {
    try {
        const { type, id, all = false } = req.body || {};
        if (!all && (!['task', 'event'].includes(type) || !uuid(id)))
            return fail(res);
        let count = 0;
        for (const table of all ? ['tasks', 'events'] : [type === 'task' ? 'tasks' : 'events']) {
            const r = all ? await query(`UPDATE ${table} SET deleted_at=NULL WHERE user_id=$1 AND deleted_at IS NOT NULL`, [req.user.id]) : await query(`UPDATE ${table} SET deleted_at=NULL WHERE user_id=$1 AND id=$2 AND deleted_at IS NOT NULL`, [req.user.id, id]);
            count += r.rowCount;
        }
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.json({
            restored: count
        });
    }
    catch (e) {
        next(e);
    }
});

// Permanently remove selected deleted items.
router.delete('/trash', async (req, res, next) => {
    try {
        const { type, id, all = false } = req.body || {};
        if (!all && (!['task', 'event'].includes(type) || !uuid(id)))
            return fail(res);
        let count = 0;
        for (const table of all ? ['tasks', 'events'] : [type === 'task' ? 'tasks' : 'events']) {
            const r = all ? await query(`DELETE FROM ${table} WHERE user_id=$1 AND deleted_at IS NOT NULL`, [req.user.id]) : await query(`DELETE FROM ${table} WHERE user_id=$1 AND id=$2 AND deleted_at IS NOT NULL`, [req.user.id, id]);
            count += r.rowCount;
        }
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.json({
            deleted: count
        });
    }
    catch (e) {
        next(e);
    }
});

// Return the saved weekly availability.
router.get('/availability', async (req, res, next) => {
    try {
        res.json((await query('SELECT * FROM availability WHERE user_id=$1 ORDER BY weekday,start_time', [req.user.id])).rows);
    }
    catch (e) {
        next(e);
    }
});

// Replace the saved availability using a database transaction.
router.put('/availability', async (req, res, next) => {
    const client = await (await import('../db.js')).pool.connect();
    try {
        const slots = req.body?.slots;
        if (!Array.isArray(slots) || slots.length > 50 || slots.some(s => !Number.isInteger(s.weekday) || s.weekday < 0 || s.weekday > 6 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.start_time) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.end_time) || s.start_time >= s.end_time))
            return fail(res);
        await client.query('BEGIN');
        await client.query('DELETE FROM availability WHERE user_id=$1', [req.user.id]);
        for (const s of slots)
            await client.query('INSERT INTO availability(user_id,weekday,start_time,end_time) VALUES($1,$2,$3,$4)', [req.user.id, s.weekday, s.start_time, s.end_time]);
        await client.query('COMMIT');
        res.json({
            slots
        });
    }
    catch (e) {
        await client.query('ROLLBACK');
        next(e);
    }
    finally {
        client.release();
    }
});

// Retrieve recorded focus sessions.
router.get('/sessions', async (req, res, next) => {
    try {
        res.json((await query('SELECT * FROM pomodoro_sessions WHERE user_id=$1 ORDER BY started_at DESC LIMIT 100', [req.user.id])).rows);
    }
    catch (e) {
        next(e);
    }
});

// Save a focus session for progress tracking.
router.post('/sessions', async (req, res, next) => {
    try {
        const { task_id = null, duration_minutes, completed = false } = req.body || {};
        if (!Number.isInteger(duration_minutes) || duration_minutes < 1 || duration_minutes > 240 || typeof completed !== 'boolean' || task_id !== null && !uuid(task_id))
            return fail(res);
        if (task_id && !(await query('SELECT id FROM tasks WHERE id=$1 AND user_id=$2', [task_id, req.user.id])).rowCount)
            return fail(res);
        const { rows } = await query('INSERT INTO pomodoro_sessions(user_id,task_id,duration_minutes,completed,finished_at) VALUES($1,$2,$3,$4,$5) RETURNING *', [req.user.id, task_id, duration_minutes, completed, completed ? new Date() : null]);
        req.io.to(`user:${req.user.id}`).emit('planner:changed');
        res.status(201).json(rows[0]);
    }
    catch (e) {
        next(e);
    }
});

// Retrieve reminders belonging to the signed-in user.
router.get('/reminders', async (req, res, next) => {
    try {
        res.json((await query('SELECT * FROM reminders WHERE user_id=$1 ORDER BY remind_at', [req.user.id])).rows);
    }
    catch (e) {
        next(e);
    }
});
router.post('/reminders', async (req, res, next) => {
    try {
        const { task_id, remind_at, message } = req.body || {};
        if (!uuid(task_id) || !date(remind_at) || typeof message !== 'string' || !message.trim())
            return fail(res);
        if (!(await query('SELECT id FROM tasks WHERE id=$1 AND user_id=$2', [task_id, req.user.id])).rowCount)
            return fail(res);
        const { rows } = await query('INSERT INTO reminders(user_id,task_id,remind_at,message) VALUES($1,$2,$3,$4) RETURNING *', [req.user.id, task_id, remind_at, message.trim()]);
        res.status(201).json(rows[0]);
    }
    catch (e) {
        next(e);
    }
});
router.patch('/reminders/:id', async (req, res, next) => {
    try {
        if (!uuid(req.params.id) || typeof req.body?.read !== 'boolean')
            return fail(res);
        const { rows } = await query('UPDATE reminders SET read=$3 WHERE id=$1 AND user_id=$2 RETURNING *', [req.params.id, req.user.id, req.body.read]);
        if (!rows.length)
            return res.status(404).json({
                error: 'Reminder not found'
            });
        res.json(rows[0]);
    }
    catch (e) {
        next(e);
    }
});

// Ask Gemini for time-management advice using the signed-in user's planner data.
router.post('/schedule', async (req, res, next) => {
    try {
        const [tasks, slots, events] = await Promise.all([
            query('SELECT title,description,due_at,estimated_minutes,priority,category FROM tasks WHERE user_id=$1 AND deleted_at IS NULL AND completed=false', [req.user.id]),
            query('SELECT weekday,start_time,end_time FROM availability WHERE user_id=$1', [req.user.id]),
            query('SELECT title,start_at,end_at,priority,category,completed FROM events WHERE user_id=$1 AND deleted_at IS NULL AND end_at>NOW() AND completed=false', [req.user.id])
        ]);
        if (!tasks.rows.length && !events.rows.length) {
            return res.json({
                summary: 'No unfinished tasks or upcoming events.', suggestions: ['Add tasks or events to receive personalized advice.']
            });
        }
        if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_MODEL) {
            return res.status(503).json({
                error: 'Configure Gemini in .env to enable AI scheduling'
            });
        }
        let timezone = 'UTC';
        try {
            timezone = new Intl.DateTimeFormat('en-US', {
                timeZone: req.body?.timezone || 'UTC'
            }).resolvedOptions().timeZone;
        }
        catch { /* Use UTC if the supplied timezone is invalid. */
        }
        try {
            const advice = await generateSchedule({
                tasks: tasks.rows,
                availability: slots.rows,
                events: events.rows,
                now: new Date().toISOString(),
                timezone
            });
            return res.json(advice);
        }
        catch (error) {
            console.error('AI scheduling:', error.message);
            return res.status(502).json({
                error: 'AI scheduling unavailable. Check Gemini configuration or try again later.'
            });
        }
    }
    catch (error) {
        next(error);
    }
});
export default router;
