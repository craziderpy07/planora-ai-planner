import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
const router = Router();
const emailOk = email => typeof email === 'string' && /^[^\s@]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(email) && email.length <= 254;

// Validate registration details and create an account with a hashed password.
router.post('/signup', async (req, res, next) => {
    try {
        const { email, password } = req.body ?? {};
        if (!emailOk(email) || typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72)
            return res.status(400).json({
                error: 'Valid email and password (8-72 characters) required'
            });
        const hash = await bcrypt.hash(password, 12);
        const { rows } = await query('INSERT INTO users(email,password_hash) VALUES($1,$2) RETURNING id,email,role', [email.trim().toLowerCase(), hash]);
        res.status(201).json({
            user: rows[0]
        });
    }
    catch (err) {
        if (err.code === '23505')
            return res.status(409).json({
                error: 'Email already registered'
            });
        next(err);
    }
});

// Check login credentials and create an authenticated session.
router.post('/login', async (req, res, next) => {
    try {
        const { email, password } = req.body ?? {};
        if (!emailOk(email) || typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72)
            return res.status(400).json({
                error: 'Email and password required'
            });
        const { rows } = await query('SELECT id,email,role,password_hash FROM users WHERE email=$1', [email.trim().toLowerCase()]);
        if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash)))
            return res.status(401).json({
                error: 'Invalid credentials'
            });
        const user = {
            id: rows[0].id, email: rows[0].email, role: rows[0].role
        };
        const session = await query('INSERT INTO auth_sessions(user_id) VALUES($1) RETURNING id', [user.id]);
        const access_token = jwt.sign({
            sid: session.rows[0].id
        }, process.env.JWT_SECRET, {
            subject: user.id, algorithm: 'HS256'
        });
        res.json({
            access_token, token_type: 'Bearer', user
        });
    }
    catch (err) {
        next(err);
    }
});
router.get('/me', requireAuth, (req, res) => res.json(req.user));

// Update the session activity time when the user interacts with Planora.
router.post('/activity', requireAuth, async (req, res, next) => {
    try {
        const result = await query("UPDATE auth_sessions SET last_activity=now() WHERE id=$1 AND last_activity > now()-interval '1 hour'", [req.sessionId]);
        if (!result.rowCount)
            return res.status(401).json({
                error: 'Session timed out', code: 'IDLE_TIMEOUT'
            });
        res.sendStatus(204);
    }
    catch (error) {
        next(error);
    }
});

// Revoke the current session when the user signs out.
router.post('/logout', requireAuth, async (req, res, next) => {
    try {
        await query('DELETE FROM auth_sessions WHERE id=$1', [req.sessionId]);
        for (const socket of await req.io.in(`session:${req.sessionId}`).fetchSockets())
            socket.disconnect(true);
        res.sendStatus(204);
    }
    catch (error) {
        next(error);
    }
});
export default router;
