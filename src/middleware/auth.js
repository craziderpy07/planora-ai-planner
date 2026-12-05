import jwt from 'jsonwebtoken';
import { query } from '../db.js';

// Verify the login token and check the server-side session before allowing access.
export async function requireAuth(req, res, next) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!token)
        return res.status(401).json({
            error: 'Bearer token required'
        });
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET, {
            algorithms: ['HS256']
        });
        if (!payload.sub || !payload.sid || payload.purpose)
            return res.status(401).json({
                error: 'Invalid token'
            });
        const { rows } = await query("SELECT u.id,u.email,u.role FROM users u JOIN auth_sessions s ON s.user_id=u.id WHERE u.id=$1 AND s.id=$2 AND s.last_activity > now()-interval '1 hour'", [payload.sub, payload.sid]);
        if (!rows.length)
            return res.status(401).json({
                error: 'Session expired or signed out', code: 'IDLE_TIMEOUT'
            });
        req.sessionId = payload.sid;
        req.user = rows[0];
        next();
    }
    catch (error) {
        if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError' || error.name === 'NotBeforeError')
            return res.status(401).json({
                error: 'Invalid or expired token'
            });
        next(error);
    }
}

// Reject requests from users who do not have the required role.
export function requireRole(role) {
    return (req, res, next) => req.user?.role === role ? next() : res.status(403).json({
        error: 'Forbidden'
    });
}
