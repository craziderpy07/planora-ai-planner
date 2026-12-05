import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPayload, reconcile } from '../src/services/googleEvents.js';
const item = {
    id: 'local', title: 'Study', due_at: '2026-12-07T18:00:00Z', priority: 'high', category: 'School', completed: true
};
const job = {
    resource_type: 'task', google_event_id: 'abc123'
};
test('deadline and completion mapping', () => {
    const payload = eventPayload(item, 'task');
    assert.equal(payload.summary, '✓ Study');
    assert.equal(payload.end.dateTime, '2026-12-07T18:15:00.000Z');
});
test('create with stable ID, then update without inserting', async () => {
    const calls = [];
    const send = async (token, method, id, body) => {
        calls.push({
            method, id, body
        });
        return method === 'PATCH' ? 404 : 200;
    };
    assert.equal(await reconcile('token', job, item, send), 'abc123');
    assert.equal(calls[1].body.id, 'abc123');
    assert.equal(await reconcile('token', job, item, async (t, m) => {
        assert.equal(m, 'PATCH');
        return 200;
    }), 'abc123');
});
test('delete and restore use a fresh ID', async () => {
    const id = await reconcile('token', job, {
        ...item, deleted_at: new Date()
    }, async (t, m) => {
        assert.equal(m, 'DELETE');
        return 204;
    });
    assert.notEqual(id, job.google_event_id);
    assert.equal(await reconcile('token', {
        ...job, google_event_id: id
    }, item, async (t, m) => m === 'PATCH' ? 404 : 200), id);
});
test('temporary failure remains retryable', async () => {
    await assert.rejects(reconcile('token', job, item, async () => 503), /503/);
});
test('event uses actual start and end', () => {
    const payload = eventPayload({
        ...item, start_at: '2026-12-07T10:00:00Z', end_at: '2026-12-07T11:00:00Z'
    }, 'event');
    assert.equal(payload.end.dateTime, '2026-12-07T11:00:00.000Z');
});
