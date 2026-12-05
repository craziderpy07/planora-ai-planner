import 'dotenv/config';
import pg from 'pg';
if (!process.env.DATABASE_URL)
    throw new Error('DATABASE_URL is missing');

// Reuse database connections instead of opening a new connection for every query.
export const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10000
});
export const query = (sql, params = []) => pool.query(sql, params);
