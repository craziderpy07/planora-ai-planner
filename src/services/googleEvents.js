import { randomUUID } from 'node:crypto';
const baseUrl = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

// Convert a Planora task or event into the Google Calendar event format.
export function eventPayload(item, type) {
    const start = new Date(type === 'task' ? item.due_at : item.start_at);
    const end = type === 'task'
        ? new Date(start.getTime() + 15 * 60000)
        : new Date(item.end_at);
    return {
        summary: `${item.completed ? '✓ ' : ''}${item.title}`,
        description: [item.description, `Priority: ${item.priority}`, `Category: ${item.category}`, type === 'task' ? 'Planora task deadline' : 'Planora event'].filter(Boolean).join('\n'),
        start: {
            dateTime: start.toISOString()
        },
        end: {
            dateTime: end.toISOString()
        },
        extendedProperties: {
            private: {
                planoraId: item.id, planoraType: type
            }
        }
    };
}

// Send an authenticated request to Google Calendar.
async function request(token, method, id, body) {
    const response = await fetch(id ? `${baseUrl}/${encodeURIComponent(id)}` : baseUrl, {
        method,
        headers: {
            Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000)
    });
    return response.status;
}

// Synchronize the current item state with its corresponding Google event.
export async function reconcile(token, job, item, send = request) {
    const id = job.google_event_id;
    if (!item || item.deleted_at || (job.resource_type === 'task' && !item.due_at)) {
        const status = await send(token, 'DELETE', id);
        if (![200, 204, 404, 410].includes(status))
            throw new Error(`Google delete: ${status}`);
        return randomUUID().replaceAll('-', '');
    }
    const payload = eventPayload(item, job.resource_type);
    let status = await send(token, 'PATCH', id, payload);
    if ([404, 410].includes(status)) {
        status = await send(token, 'POST', null, {
            ...payload, id
        });
        if (status === 409)
            status = await send(token, 'PATCH', id, payload);
    }
    if (status < 200 || status >= 300)
        throw new Error(`Google sync: ${status}`);
    return id;
}
