import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { query, pool } from './db.js';
import authRoutes from './routes/auth.js';
import taskRoutes from './routes/tasks.js';
import externalRoutes from './routes/external.js';
import adminRoutes from './routes/admin.js';
import plannerRoutes from './routes/planner.js';
import aiRoutes from './routes/ai.js';
import calendarRoutes from './routes/calendar.js';
import { startGoogleSync } from './services/googleSync.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Check the required secret before starting the server.
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)
    throw new Error('JWT_SECRET must be at least 32 characters');
const app = express();
const server = createServer(app);
const origins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map(s => s.trim());
const io = new Server(server, {
    cors: {
        origin: origins
    }
});

// Check that a live connection belongs to a session that has not expired.
async function activeSocketSession(payload) {
    if (!payload.sid || !payload.sub || payload.purpose)
        return false;
    const result = await query("SELECT 1 FROM auth_sessions WHERE id=$1 AND user_id=$2 AND last_activity > now()-interval '1 hour'", [payload.sid, payload.sub]);
    return result.rowCount > 0;
}

// Authenticate each Socket.IO connection before accepting it.
io.use(async (socket, next) => {
    try {
        const payload = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET, {
            algorithms: ['HS256']
        });
        if (!await activeSocketSession(payload))
            return next(new Error('Unauthorized'));
        socket.userId = payload.sub;
        socket.sessionId = payload.sid;
        next();
    }
    catch {
        next(new Error('Unauthorized'));
    }
});

// Keep live updates separate for each user and disconnect expired sessions.
io.on('connection', socket => {
    socket.join(`user:${socket.userId}`);
    socket.join(`session:${socket.sessionId}`);
    const timer = setInterval(async () => {
        try {
            if (!await activeSocketSession({
                sid: socket.sessionId, sub: socket.userId
            }))
                socket.disconnect(true);
        }
        catch {
        }
    }, 15000);
    socket.on('disconnect', () => clearInterval(timer));
});

// Configure security headers, allowed origins, and JSON request parsing.
app.use(helmet());
app.use(cors({
    origin: origins
}));
app.use(express.json({
    limit: '100kb'
}));
app.use((req, res, next) => {
    req.io = io;
    next();
});
app.get('/api/health', async (req, res, next) => {
    try {
        await query('SELECT 1');
        res.json({
            status: 'ok', service: 'Planora API', database: 'Neon PostgreSQL'
        });
    }
    catch (e) {
        next(e);
    }
});

// Register the API routes and limit repeated login and signup requests.
app.use('/api/auth', rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, skip: req => !['/login', '/signup'].includes(req.path), standardHeaders: 'draft-7', legacyHeaders: false
}), authRoutes);
app.use('/api/planner', plannerRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/external', externalRoutes);
app.use('/api/admin', adminRoutes);

// Workspace URLs return the login shell, which verifies the session before showing any page.
app.get(['/dashboard', '/calendar', '/focus', '/settings', '/admin', '/tasks'], (req, res) => {
    res.redirect('/');
});

// Serve the frontend files from the public folder.
app.use(express.static(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public')));
app.use((req, res) => res.status(404).json({
    error: 'Route not found'
}));
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({
        error: 'Internal server error'
    });
});

// Start the HTTP server and the background calendar synchronization worker.
const port = Number(process.env.PORT) || 3000;
const stopGoogleSync = startGoogleSync(io);
server.listen(port, () => console.log(`Planora API running at http://localhost:${port}`));
process.on('SIGTERM', () => {
    stopGoogleSync();
    server.close(() => pool.end());
});
