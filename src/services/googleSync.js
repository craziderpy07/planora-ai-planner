import { pool } from '../db.js';
import { access } from '../routes/calendar.js';
import { reconcile } from './googleEvents.js';

// Process a queued calendar change and handle synchronization failures.
async function processJob(io) {
    const client = await pool.connect();
    let job;
    try {
        await client.query('BEGIN');
        const result = await client.query(`SELECT j.* FROM google_sync_jobs j JOIN calendar_connections c USING(user_id)
            WHERE j.pending AND j.next_attempt <= NOW() AND c.google_subject IS NOT NULL
            ORDER BY j.next_attempt LIMIT 1 FOR UPDATE OF j,c SKIP LOCKED`);
        job = result.rows[0];
        if (!job) {
            await client.query('COMMIT');
            return false;
        }
        const params = [job.resource_id, job.user_id];
        const table = job.resource_type === 'task' ? 'tasks' : 'events';
        const item = (await client.query(`SELECT * FROM ${table} WHERE id=$1 AND user_id=$2`, params)).rows[0];
        try {
            const token = await access(job.user_id, client.query.bind(client));
            if (!token)
                throw new Error('Google Calendar disconnected');
            const id = await reconcile(token, job, item);
            await client.query('UPDATE google_sync_jobs SET google_event_id=$4,pending=false,attempts=0,last_error=NULL WHERE user_id=$1 AND resource_type=$2 AND resource_id=$3', [job.user_id, job.resource_type, job.resource_id, id]);
        }
        catch (error) {
            const delay = Math.min(3600, 5 * 2 ** Math.min(job.attempts, 10));
            await client.query('UPDATE google_sync_jobs SET attempts=attempts+1,last_error=$4,next_attempt=NOW()+$5*interval \'1 second\' WHERE user_id=$1 AND resource_type=$2 AND resource_id=$3', [job.user_id, job.resource_type, job.resource_id, String(error.message).slice(0, 200), delay]);
        }
        await client.query('COMMIT');
        io.to(`user:${job.user_id}`).emit('calendar:sync');
        return true;
    }
    catch (error) {
        await client.query('ROLLBACK');
        console.error('Calendar sync worker:', error.code || error.name);
        return false;
    }
    finally {
        client.release();
    }
}

// Run the synchronization worker periodically while the server is running.
export function startGoogleSync(io) {
    let stopped = false;
    let timer;
    async function tick() {
        try {
            for (let i = 0; i < 10 && !stopped; i++)
                if (!await processJob(io))
                    break;
        }
        catch (error) {
            console.error('Calendar sync:', error.code || error.name);
        }
        finally {
            if (!stopped)
                timer = setTimeout(tick, 2000);
        }
    }
    timer = setTimeout(tick, 2000);
    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}
