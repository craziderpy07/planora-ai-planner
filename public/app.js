// Keep the current user, planner data, and timer state in one place.
const $ = id => document.getElementById(id);
let token = localStorage.getItem('planora_token');
let user = null;
let tasks = [];
let events = [];
let trash = [];
let slots = [];
let socket = null;
let month = new Date();
let signup = false;
let timerId = null;
let remaining = 1500;
let running = false;

// Escape user text before placing it inside HTML.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const date = s => s ? new Date(s).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
}) : 'No deadline';
const local = s => s ? new Date(new Date(s).getTime() - new Date(s).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
function notice(s) {
    $('message').textContent = s;
    setTimeout(() => {
        if ($('message').textContent === s)
            $('message').textContent = '';
    }, 5000);
}

// Send requests to the backend and attach the login token when available.
async function api(path, options = {}) {
    const requestToken = token;
    const r = await fetch('/api' + path, {
        ...options, headers: {
            'Content-Type': 'application/json', ...(token ? {
                Authorization: `Bearer ${token}`
            } : {}), ...options.headers
        }
    });
    if (r.status === 204)
        return null;
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && token && token === requestToken && !path.startsWith('/auth/login'))
        endSession(data.code === 'IDLE_TIMEOUT');
    if (!r.ok)
        throw Error(data.error || `Request failed (${r.status})`);
    return data;
}

// Load the current tasks, events, availability, and deleted items together.
async function load() {
    try {
        [tasks, events, slots, trash] = await Promise.all([api('/tasks'), api('/planner/events'), api('/planner/availability'), api('/planner/trash')]);
        render();
    }
    catch (e) {
        notice(e.message);
    }
}

// Switch between the login screen and workspace and listen for live updates.
function authView(authorized) {
    authorized = Boolean(authorized && token && user);
    clearAdminStats();
    $('auth').hidden = authorized;
    $('app').hidden = !authorized;
    if (authorized) {
        $('account').textContent = user.email;
        view('dashboard');
        load();
        if (socket)
            socket.disconnect();
        socket = io({
            auth: {
                token
            }
        });
        for (const name of ['task:created', 'task:updated', 'task:deleted', 'planner:changed'])
            socket.on(name, load);
        socket.on('calendar:sync', calendarStatus);
    }
}

// Switch the authentication form between login and registration.
function setAuthMode(isSignup) {
    signup = isSignup;
    $('auth-submit').textContent = signup ? 'Create account' : 'Log in';
    $('toggle-auth').textContent = signup ? 'Already registered? Log in' : 'New here? Create an account';
    $('toggle-auth').href = signup ? '#login' : '#signup';
    $('auth-error').textContent = '';
}
$('toggle-auth').onclick = event => {
    event.preventDefault();
    setAuthMode(!signup);
};

// Display authentication feedback and animate the submit button.
function authNotification(message, success = false) {
    const button = $('auth-submit');
    const dialog = $('auth-notification');
    const state = success ? 'success' : 'failure';
    button.classList.remove('success', 'failure');
    void button.offsetWidth;
    button.classList.add(state);
    setTimeout(() => button.classList.remove(state), 550);
    dialog.className = state;
    $('auth-notification-title').textContent = success ? 'Success' : 'Please check your information';
    $('auth-notification-text').textContent = message;
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', resolve, {
        once: true
    }));
}

$('auth-notification-ok').onclick = () => $('auth-notification').close();

// Validate the form before sending credentials to the server.
$('auth-form').onsubmit = async (event) => {
    event.preventDefault();
    const email = $('email').value.trim();
    const password = $('password').value;
    const action = signup ? 'sign up' : 'log in';
    if (!email)
        return authNotification(`Email must be entered in order to ${action}.`);
    if (!password)
        return authNotification(`Password must be entered in order to ${action}.`);
    if (!/^[^\s@]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(email) || !$('email').validity.valid || email.length > 254)
        return authNotification('Enter a valid email address, such as name@gmail.com.');
    if (password.length < 8)
        return authNotification('Password must contain at least 8 characters.');
    if (new TextEncoder().encode(password).length > 72)
        return authNotification('Password must not exceed 72 UTF-8 bytes.');
    const button = $('auth-submit');
    button.disabled = true;
    try {
        const body = JSON.stringify({
            email, password
        });
        if (signup) {
            await api('/auth/signup', {
                method: 'POST', body
            });
            await authNotification('You have successfully registered!', true);
            setAuthMode(false);
            $('password').value = '';
        }
        else {
            const result = await api('/auth/login', {
                method: 'POST', body
            });
            token = result.access_token;
            user = result.user;
            localStorage.setItem('planora_token', token);
            localStorage.setItem('planora_activity', String(Date.now()));
            await authNotification('You have successfully signed in!', true);
            if (token && user)
                authView(true);
            $('password').value = '';
        }
    }
    catch (error) {
        await authNotification(error.message);
    }
    finally {
        button.disabled = false;
    }
};

$('logout').onclick = async () => {
    try {
        await api('/auth/logout', {
            method: 'POST'
        });
    }
    catch {
    }
    endSession(false);
};

// Track inactivity so unattended sessions expire after one hour.
const idleLimit = 60 * 60 * 1000;
let lastPing = 0;
function endSession(idle, clear = true) {
    if (clear) {
        localStorage.removeItem('planora_token');
        localStorage.removeItem('planora_activity');
    }
    token = null;
    user = null;
    socket?.disconnect();
    resetFocus();
    clearGoogleEvents();
    tasks = [];
    events = [];
    slots = [];
    trash = [];
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    authView(false);
    if (idle)
        $('idle-dialog').showModal();
}

$('idle-ok').onclick = () => $('idle-dialog').close();
function checkIdle() {
    if (!token)
        return false;
    if (localStorage.getItem('planora_token') !== token) {
        endSession(false, false);
        return false;
    }
    const last = Number(localStorage.getItem('planora_activity'));
    if (!last || Date.now() - last >= idleLimit) {
        endSession(true);
        return false;
    }
    return true;
}

function activity() {
    if (!checkIdle())
        return;
    if (Date.now() - Number(localStorage.getItem('planora_activity')) >= 1000)
        localStorage.setItem('planora_activity', String(Date.now()));
    if (Date.now() - lastPing >= 15000) {
        lastPing = Date.now();
        api('/auth/activity', {
            method: 'POST'
        }).catch(() => {
        });
    }
}

for (const name of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'])
    document.addEventListener(name, activity, {
        passive: true
    });

setInterval(checkIdle, 1000);
window.addEventListener('focus', checkIdle);
document.addEventListener('visibilitychange', checkIdle);
window.addEventListener('storage', e => {
    if (e.key === 'planora_token' && token && e.newValue !== token)
        endSession(false, false);
});

// Show the selected page and update the navigation.
function view(name) {
    // Do not open workspace pages until the session has been verified.
    if (!user || !token || !checkIdle() || $('app').hidden)
        return;
    if (!['dashboard', 'calendar', 'focus', 'settings'].includes(name))
        return;
    $('new-task').hidden = name === 'calendar';
    document.querySelectorAll('.view').forEach(el => el.hidden = el.id !== name);
    document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
    const titles = {
        dashboard: 'Dashboard', calendar: 'Calendar', focus: 'Pomodoro Timer', settings: 'Settings'
    };
    $('page-title').textContent = titles[name];
    $('subtitle').textContent = name === 'dashboard' ? 'Your AI-powered Planner.' : 'Your AI-powered Planner.';
    if (name === 'settings') {
        calendarStatus();
        loadAdminStats();
    }
}

// Clear administrator information whenever the session changes.
function clearAdminStats() {
    $('admin-section').hidden = true;
    $('admin-users').textContent = '—';
    $('admin-tasks').textContent = '—';
    $('admin-status').textContent = '';
}

// Request administrator totals only after checking the current user's role.
async function loadAdminStats() {
    const currentToken = token;
    if (!user || !currentToken || $('app').hidden || user.role !== 'admin') {
        clearAdminStats();
        return;
    }

    clearAdminStats();
    try {
        const stats = await api('/admin/stats');
        if (token !== currentToken || user?.role !== 'admin')
            return;
        $('admin-section').hidden = false;
        $('admin-users').textContent = stats.users;
        $('admin-tasks').textContent = stats.tasks;
        $('admin-status').textContent = 'Statistics updated.';
    }
    catch (error) {
        if (token !== currentToken)
            return;
        clearAdminStats();
        notice(error.message);
    }
}

$('refresh-admin').onclick = loadAdminStats;

document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => view(b.dataset.view));
function row(t) {
    return `<div class="task-row"><input aria-label="Complete ${esc(t.title)}" type="checkbox" data-complete="${t.id}" ${t.completed ? 'checked' : ''} style="width:18px"><div class="task-info"><strong class="${t.completed ? 'done' : ''}">${esc(t.title)}</strong><small>Task · ${esc(t.category)} · ${date(t.due_at)} · ${t.estimated_minutes || '?'} min</small></div><span class="pill ${esc(t.priority)}">${esc(t.priority)}</span><button class="secondary" data-edit="${t.id}">Edit</button><button class="danger" aria-label="Delete task" data-delete="${t.id}">✕</button></div>`;
}

function eventRow(e) {
    return `<div class="task-row"><input type="checkbox" data-event-complete="${e.id}" aria-label="Complete ${esc(e.title)}" ${e.completed ? 'checked' : ''}><div class="task-info"><strong class="${e.completed ? 'done' : ''}">${esc(e.title)}</strong><small>Event · ${esc(e.category || 'general')} · ${date(e.start_at)}–${date(e.end_at)}</small></div><span class="pill ${esc(e.priority || 'medium')}">${esc(e.priority || 'medium')}</span><button class="secondary" data-event-edit="${e.id}">Edit</button><button class="danger" aria-label="Delete event" data-event-delete="${e.id}">✕</button></div>`;
}

let trashExpanded = false;

// Display deleted items and provide restoration and permanent deletion controls.
function renderTrash() {
    const list = trash.map(x => `<div class="task-row"><div class="task-info"><strong>${esc(x.title)}</strong><small>${esc(x.type)}</small></div><button class="secondary" data-trash-restore="${x.type}:${x.id}">Undo deletion</button></div>`).join('') || '<p class="muted">No deleted items.</p>';
    const html = `<div class="panel-heading"><h2>Recently Deleted (${trash.length})</h2><button class="secondary" data-trash-toggle aria-label="${trashExpanded ? 'Collapse' : 'Expand'} Recently Deleted" aria-expanded="${trashExpanded}">${trashExpanded ? '▲' : '▼'}</button></div>${trashExpanded ? `<div class="trash-actions"><button class="secondary" data-trash-all ${trash.length ? '' : 'disabled'}>Mass Undo Deletion</button><button class="danger" data-trash-clear ${trash.length ? '' : 'disabled'}>Permanently Clear</button></div>${list}` : ''}`;
    for (const id of ['trash-dashboard', 'trash-calendar'])
        $(id).innerHTML = html;
}

// Build the segmented experience bar from the completion percentage.
function pixelProgress(completed, total, label, extraClass = '') {
    const percent = total ? Math.round(completed / total * 100) : 0;
    const segments = Array.from({
        length: 20
    }, (_, index) => {
        const fill = Math.max(0, Math.min(100, (percent - index * 5) * 20));
        return `<span class="exp-segment" aria-hidden="true"><span class="exp-segment-fill" style="display:block;width:${fill}%"></span></span>`;
    }).join('');
    return `<p>${label}: ${completed} of ${total} complete (${percent}%)</p><div class="progress-track pixel-exp ${extraClass}" role="progressbar" aria-label="${label} completion" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">${segments}</div>`;
}

// Filter tasks and events without changing their saved information.
function matchesDashboardFilter(item, filter) {
    if (filter === 'tasks')
        return item.kind === 'task';
    if (filter === 'events')
        return item.kind === 'event';
    if (filter === 'completed')
        return item.completed;
    if (filter === 'open')
        return !item.completed;
    if (filter === 'upcoming') {
        const now = Date.now();
        const time = Date.parse(item.at);
        return !item.completed && time >= now && time < now + 7 * 86400000;
    }
    return false;
}

// Refresh the dashboard and other views using the current planner data.
function render() {
    const open = tasks.filter(t => !t.completed), done = tasks.length - open.length, soon = open.filter(t => t.due_at && new Date(t.due_at) >= new Date() && new Date(t.due_at) < Date.now() + 7 * 86400000);
    $('stat-open').textContent = open.length;
    $('stat-done').textContent = done;
    $('stat-soon').textContent = soon.length;
    api('/planner/sessions').then(s => {
        $('stat-focus').textContent = s.filter(x => x.completed).reduce((a, x) => a + x.duration_minutes, 0) + 'm';
    }).catch(() => {
    });
    const filter = $('task-filter').value;
    const items = [...tasks.map(t => ({
        ...t, kind: 'task', at: t.due_at
    })), ...events.map(e => ({
        ...e, kind: 'event', at: e.start_at
    }))];
    $('upcoming').innerHTML = items.filter(x => matchesDashboardFilter(x, filter)).sort((a, b) => Number(a.completed) - Number(b.completed) || (a.at ? +new Date(a.at) : Infinity) - (b.at ? +new Date(b.at) : Infinity)).map(x => x.kind === 'task' ? row(x) : eventRow(x)).join('') || '<p class="muted">No matching tasks or events.</p>';
    $('progress').innerHTML = pixelProgress(done, tasks.length, 'Tasks') + pixelProgress(events.filter(e => e.completed).length, events.length, 'Events', 'events-exp');
    for (const id of ['ai-task', 'focus-task']) {
        const selected = $(id).value;
        $(id).innerHTML = '<option value="">Select a task</option>' + open.map(t => `<option value="${t.id}">${esc(t.title)}</option>`).join('');
        if (id === 'focus-task' && focusSession?.taskId && !open.some(t => t.id === focusSession.taskId))
            $(id).add(new Option(focusSession.title, focusSession.taskId));
        $(id).value = selected;
    }
    renderCalendar();
    renderSlots();
    renderTrash();
}

document.addEventListener('click', async (e) => {
    const edit = e.target.closest('[data-edit]'), del = e.target.closest('[data-delete]');
    try {
        if (edit)
            openTask(tasks.find(t => t.id === edit.dataset.edit));
        if (del && confirm('Delete this task?')) {
            await api('/tasks/' + del.dataset.delete, {
                method: 'DELETE'
            });
            await load();
        }
    }
    catch (err) {
        notice(err.message);
    }
});

document.addEventListener('change', async (e) => {
    if (e.target.dataset.complete) {
        try {
            await api('/tasks/' + e.target.dataset.complete, {
                method: 'PATCH', body: JSON.stringify({
                    completed: e.target.checked
                })
            });
            await load();
        }
        catch (err) {
            notice(err.message);
        }
    }
});

document.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b)
        return;
    try {
        if (b.hasAttribute('data-event-edit'))
            editEvent(events.find(x => x.id === b.dataset.eventEdit));
        if (b.hasAttribute('data-event-delete')) {
            const x = events.find(x => x.id === b.dataset.eventDelete);
            if (x && confirm(`Delete event "${x.title}"?`)) {
                await api('/planner/events/' + x.id, {
                    method: 'DELETE'
                });
                await load();
            }
        }
        if (b.hasAttribute('data-trash-toggle')) {
            trashExpanded = !trashExpanded;
            renderTrash();
        }
        if (b.hasAttribute('data-trash-restore')) {
            const [type, id] = b.dataset.trashRestore.split(':');
            if (confirm('Undo deletion and restore this item?')) {
                await api('/planner/trash/restore', {
                    method: 'POST', body: JSON.stringify({
                        type, id
                    })
                });
                await load();
            }
        }
        if (b.hasAttribute('data-trash-all') && confirm(`Restore all ${trash.length} deleted items?`)) {
            await api('/planner/trash/restore', {
                method: 'POST', body: JSON.stringify({
                    all: true
                })
            });
            await load();
        }
        if (b.hasAttribute('data-trash-clear') && confirm('Permanently delete all recently deleted items? This cannot be undone.')) {
            await api('/planner/trash', {
                method: 'DELETE', body: JSON.stringify({
                    all: true
                })
            });
            await load();
        }
    }
    catch (err) {
        notice(err.message);
    }
});

document.addEventListener('change', async (e) => {
    if (e.target.hasAttribute('data-event-complete')) {
        try {
            await api('/planner/events/' + e.target.dataset.eventComplete, {
                method: 'PATCH', body: JSON.stringify({
                    completed: e.target.checked
                })
            });
            await load();
        }
        catch (err) {
            notice(err.message);
        }
    }
});

for (const id of ['task-category', 'event-category'])
    $(id).addEventListener('input', e => {
        e.target.value = e.target.value.replace(/[^A-Za-z ]/g, '');
    });
$('task-filter').onchange = render;

// Fill the task dialog with existing values when editing a task.
function openTask(t) {
    $('task-form').reset();
    $('task-id').value = t?.id || '';
    $('dialog-title').textContent = t ? 'Edit task' : 'New task';
    $('task-title').value = t?.title || '';
    $('task-description').value = t?.description || '';
    $('task-due').value = local(t?.due_at);
    $('task-minutes').value = t?.estimated_minutes || '';
    $('task-priority').value = t?.priority || 'medium';
    $('task-category').value = t?.category || 'general';
    $('task-dialog').showModal();
}

$('new-task').onclick = () => openTask();
$('calendar-new-task').onclick = () => openTask();
$('close-dialog').onclick = () => $('task-dialog').close();
$('task-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!/^[A-Za-z ]+$/.test($('task-category').value))
        return notice('Category must contain only letters and spaces');
    const id = $('task-id').value, payload = {
        title: $('task-title').value, description: $('task-description').value, due_at: $('task-due').value ? new Date($('task-due').value).toISOString() : null, estimated_minutes: $('task-minutes').value ? Number($('task-minutes').value) : null, priority: $('task-priority').value.trim().toLowerCase(), category: $('task-category').value
    };
    try {
        await api(id ? '/tasks/' + id : '/tasks', {
            method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload)
        });
        $('task-dialog').close();
        await load();
        notice('Task saved');
    }
    catch (err) {
        notice(err.message);
    }
};

// Build the monthly calendar and place tasks and events on their dates.
function renderCalendar() {
    const year = month.getFullYear(), m = month.getMonth();
    $('month-label').textContent = month.toLocaleDateString(undefined, {
        month: 'long', year: 'numeric'
    });
    const offset = new Date(year, m, 1).getDay(), today = new Date();
    let html = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `<div class="calendar-weekday">${d}</div>`).join('');
    for (let i = 0; i < 42; i++) {
        const d = new Date(year, m, 1 - offset + i), same = d.getMonth() === m;
        const matches = [...events.map(e => ({
            id: e.id, title: e.title, at: e.start_at, type: 'event', completed: e.completed
        })), ...tasks.filter(t => t.due_at).map(t => ({
            id: t.id, title: t.title, at: t.due_at, type: 'task', completed: t.completed
        }))].filter(x => new Date(x.at).toDateString() === d.toDateString());
        html += `<div class="calendar-day ${same ? '' : 'other'} ${today.toDateString() === d.toDateString() ? 'today' : ''}"><strong>${d.getDate()}</strong><div class="calendar-items">${matches.map(x => `<div class="calendar-entry"><button type="button" class="calendar-chip ${x.type} ${x.completed ? 'done' : ''}" data-calendar-edit="${x.type}" data-id="${x.id}" title="Edit ${esc(x.title)}">${esc(x.title)}</button><button type="button" class="calendar-remove" data-calendar-delete="${x.type}" data-id="${x.id}" aria-label="Delete ${esc(x.title)}" title="Delete">×</button></div>`).join('')}</div></div>`;
    }
    $('calendar-grid').innerHTML = html;
}

function resetEventForm() {
    $('event-form').reset();
    $('event-id').value = '';
    $('event-form-heading').textContent = 'Add an event';
    $('event-submit').textContent = 'Add to calendar';
    $('cancel-event-edit').hidden = true;
}

// Fill the event form so the user can edit an existing event.
function editEvent(event) {
    if (!event)
        return;
    $('event-id').value = event.id;
    $('event-title').value = event.title;
    $('event-description').value = event.description || '';
    $('event-priority').value = event.priority || 'medium';
    $('event-category').value = event.category || 'general';
    $('event-start').value = local(event.start_at);
    $('event-end').value = local(event.end_at);
    $('event-form-heading').textContent = 'Edit event';
    $('event-submit').textContent = 'Save changes';
    $('cancel-event-edit').hidden = false;
    $('event-dialog').showModal();
    $('event-title').focus();
}

$('new-event').onclick = () => {
    resetEventForm();
    $('event-dialog').showModal();
};

// Close the event window without saving any changes.
$('close-event-dialog').onclick = () => $('event-dialog').close();

$('cancel-event-edit').onclick = () => {
    $('event-dialog').close();
    resetEventForm();
};

$('calendar-grid').addEventListener('click', async (e) => {
    const edit = e.target.closest('[data-calendar-edit]'), del = e.target.closest('[data-calendar-delete]');
    if (edit) {
        if (edit.dataset.calendarEdit === 'task')
            openTask(tasks.find(t => t.id === edit.dataset.id));
        else
            editEvent(events.find(ev => ev.id === edit.dataset.id));
        return;
    }
    if (del) {
        const kind = del.dataset.calendarDelete, id = del.dataset.id, entry = kind === 'task' ? tasks.find(t => t.id === id) : events.find(ev => ev.id === id);
        if (!entry || !confirm(`Delete ${kind} "${entry.title}"?`))
            return;
        try {
            await api(kind === 'task' ? '/tasks/' + id : '/planner/events/' + id, {
                method: 'DELETE'
            });
            if (kind === 'event' && $('event-id').value === id) {
                $('event-dialog').close();
                resetEventForm();
            }
            await load();
            notice(`${kind === 'task' ? 'Task' : 'Event'} deleted`);
        }
        catch (err) {
            notice(err.message);
        }
    }
});

$('prev-month').onclick = () => {
    month.setMonth(month.getMonth() - 1);
    renderCalendar();
};

$('next-month').onclick = () => {
    month.setMonth(month.getMonth() + 1);
    renderCalendar();
};

$('event-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
        const id = $('event-id').value, start = new Date($('event-start').value), end = new Date($('event-end').value);
        if (end <= start)
            return notice('End time must be after start time');
        if (!/^[A-Za-z ]+$/.test($('event-category').value))
            return notice('Category must contain only letters and spaces');
        await api(id ? '/planner/events/' + id : '/planner/events', {
            method: id ? 'PATCH' : 'POST', body: JSON.stringify({
                title: $('event-title').value, description: $('event-description').value, start_at: start.toISOString(), end_at: end.toISOString(), priority: $('event-priority').value, category: $('event-category').value
            })
        });
        $('event-dialog').close();
        resetEventForm();
        await load();
        notice(id ? 'Event updated' : 'Event added');
    }
    catch (err) {
        notice(err.message);
    }
};

// Request an AI breakdown for the selected task.
$('ai-plan').onclick = async () => {
    if (!$('ai-task').value)
        return notice('Choose a task first');
    $('ai-result').textContent = 'Creating your plan…';
    try {
        const { plan } = await api('/ai/plan', {
            method: 'POST', body: JSON.stringify({
                task_id: $('ai-task').value
            })
        });
        $('ai-result').innerHTML = `<p>${esc(plan.summary)}</p><p><b>Priority:</b> ${esc(plan.priority_reason)}</p>${(plan.subtasks || []).map(s => `<div class="result-item">☑ ${esc(s.title)} · ${Number(s.estimated_minutes) || 0} min</div>`).join('')}`;
    }
    catch (err) {
        $('ai-result').textContent = err.message;
    }
};

// Request personalized advice without creating or saving calendar time blocks.
$('schedule').onclick = async () => {
    const button = $('schedule');
    const results = $('schedule-results');
    button.disabled = true;
    results.textContent = 'Generating suggestions...';
    try {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const plan = await api('/planner/schedule', {
            method: 'POST',
            body: JSON.stringify({
                timezone
            })
        });
        results.innerHTML = `<p>${esc(plan.summary)}</p><ul class="schedule-advice">${plan.suggestions.map(text => `<li>${esc(text)}</li>`).join('')}</ul>`;
    }
    catch (error) {
        results.textContent = error.message;
    }
    finally {
        button.disabled = false;
    }
};

// These names match the weekday numbers stored in the database.
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Convert a stored 24-hour time to a readable 12-hour time without changing the timezone.
function formatAvailabilityTime(time) {
    const [hour, minute] = time.split(':');
    const hours = Number(hour);
    const period = hours >= 12 ? 'PM' : 'AM';
    const displayHour = hours % 12 || 12;
    return `${displayHour}:${minute} ${period}`;
}

// Show the saved availability and connect each Remove button to its own time slot.
function renderSlots() {
    const list = $('availability-list');
    list.innerHTML = slots.map((slot, index) => `
        <div class="event-row">
            <span style="flex:1">${days[slot.weekday]} · ${formatAvailabilityTime(slot.start_time)}–${formatAvailabilityTime(slot.end_time)}</span>
            <button class="danger" data-remove-slot="${index}">Remove</button>
        </div>
    `).join('');
    document.querySelectorAll('[data-remove-slot]').forEach(button => {
        button.onclick = () => {
            const index = Number(button.dataset.removeSlot);
            const nextSlots = slots.filter((slot, i) => i !== index);
            saveSlots(nextSlots);
        };
    });
}

// Save availability in the original 24-hour format used by the scheduling API.
async function saveSlots(next) {
    try {
        const savedSlots = next.map(slot => ({
            weekday: slot.weekday,
            start_time: slot.start_time.slice(0, 5),
            end_time: slot.end_time.slice(0, 5)
        }));
        await api('/planner/availability', {
            method: 'PUT',
            body: JSON.stringify({
                slots: savedSlots
            })
        });
        await load();
    }
    catch (error) {
        notice(error.message);
    }
}

// Add the selected weekday and time range when the availability form is submitted.
$('availability-form').onsubmit = event => {
    event.preventDefault();
    const newSlot = {
        weekday: Number($('weekday').value),
        start_time: $('available-start').value,
        end_time: $('available-end').value
    };
    saveSlots([...slots, newSlot]);
};

// Check the Google Calendar connection and synchronization status.
async function calendarStatus() {
    try {
        const s = await api('/calendar/status');
        $('calendar-status').textContent = s.connected ? 'Connected to Google Calendar' : s.configured ? 'Not connected' : 'Google OAuth credentials not configured';
        $('sync-google').disabled = !s.syncReady;
        $('google-sync-status').textContent = s.connected && !s.syncReady ? 'Reconnect Google Calendar to enable automatic sync.' : s.syncReady ? `${s.sync?.pending || 0} pending · ${s.sync?.failed || 0} retrying. New changes sync automatically.` : '';
    }
    catch (e) {
        notice(e.message);
    }
}

$('connect-calendar').onclick = async () => {
    try {
        const { url } = await api('/calendar/connect');
        location.assign(url);
    }
    catch (e) {
        notice(e.message);
    }
};

$('disconnect-calendar').onclick = async () => {
    try {
        await api('/calendar/disconnect', {
            method: 'DELETE'
        });
        clearGoogleEvents();
        calendarStatus();
    }
    catch (e) {
        notice(e.message);
    }
};

let googleLoadVersion = 0;

// Clear the displayed Google events when they are no longer needed.
function clearGoogleEvents() {
    googleLoadVersion++;
    $('google-events-section').hidden = true;
    $('google-events-section').open = false;
    $('google-events').replaceChildren();
    $('google-event-count').textContent = '';
    $('load-google').disabled = false;
}
$('load-google').onclick = async () => {
    const version = ++googleLoadVersion;
    const section = $('google-events-section');
    section.hidden = false;
    section.open = true;
    $('google-event-count').textContent = '';
    $('google-events').textContent = 'Loading Google events...';
    $('load-google').disabled = true;
    try {
        const events = await api('/calendar/events');
        if (version !== googleLoadVersion)
            return;
        $('google-event-count').textContent = `(${events.length})`;
        $('google-events').innerHTML = events.map(event => `<div class="result-item">${esc(event.summary || 'Untitled')} · ${esc(date(event.start?.dateTime || event.start?.date))}</div>`).join('') || 'No upcoming events';
    }
    catch (error) {
        if (version !== googleLoadVersion)
            return;
        $('google-events').textContent = error.message;
        notice(error.message);
    }
    finally {
        if (version === googleLoadVersion)
            $('load-google').disabled = false;
    }
};

// Keep one shared focus session for the timer page and banner.
let focusSession = null;
let focusFinish = 0;

// Update both timer displays using the same remaining time.
function timerRender() {
    const display = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
    $('timer').textContent = display;
    $('banner-timer').textContent = display;
    $('focus-banner').hidden = !focusSession;
    $('banner-task').textContent = focusSession?.title || 'General focus';
    $('focus-task').disabled = Boolean(focusSession);
    $('focus-length').disabled = Boolean(focusSession);
    for (const id of ['focus-start', 'banner-start'])
        $(id).disabled = running;
    for (const id of ['focus-pause', 'banner-pause'])
        $(id).disabled = !running;
}

function stop() {
    if (running)
        remaining = Math.max(0, Math.ceil((focusFinish - Date.now()) / 1000));
    clearInterval(timerId);
    running = false;
    timerRender();
}

function resetFocus() {
    stop();
    focusSession = null;
    const minutes = Number($('focus-length').value);
    remaining = Number.isInteger(minutes) && minutes >= 1 && minutes <= 240 ? minutes * 60 : 1500;
    $('focus-status').textContent = '';
    timerRender();
}

// Record a completed focus session and refresh the planner.
async function completeFocus() {
    const session = focusSession;
    if (!session)
        return;
    stop();
    focusSession = null;
    remaining = 0;
    timerRender();
    $('focus-status').textContent = 'Session completed!';
    notice('Focus session completed!');
    try {
        await api('/planner/sessions', {
            method: 'POST', body: JSON.stringify({
                task_id: session.taskId || null, duration_minutes: session.minutes, completed: true
            })
        });
        await load();
    }
    catch (error) {
        notice(error.message);
    }
}

// Start or resume the current focus session.
function startFocus() {
    if (running)
        return;
    if (!focusSession) {
        const minutes = Number($('focus-length').value);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240)
            return notice('Choose 1–240 minutes');
        const taskId = $('focus-task').value;
        focusSession = {
            taskId, minutes, title: taskId ? $('focus-task').selectedOptions[0].textContent : 'General focus'
        };
        remaining = minutes * 60;
    }
    running = true;
    focusFinish = Date.now() + remaining * 1000;
    $('focus-status').textContent = 'Session running';
    timerRender();
    timerId = setInterval(() => {
        remaining = Math.max(0, Math.ceil((focusFinish - Date.now()) / 1000));
        timerRender();
        if (!remaining)
            completeFocus();
    }, 250);
}

// Pause the countdown without losing the remaining time.
function pauseFocus() {
    if (!running)
        return;
    stop();
    if (!remaining)
        return completeFocus();
    $('focus-status').textContent = 'Session paused';
}
$('focus-start').onclick = $('banner-start').onclick = startFocus;
$('focus-pause').onclick = $('banner-pause').onclick = pauseFocus;
$('focus-reset').onclick = resetFocus;
$('focus-length').onchange = resetFocus;
timerRender();
const startupToken = token;
if (token && checkIdle())
    api('/auth/me').then(u => {
        if (token === startupToken && checkIdle()) {
            user = u;
            authView(true);
            activity();
        }
    }).catch(e => {
        if (token) {
            $('auth-error').textContent = e.message;
        }
    });
else
    authView(false);

// Queue existing items again and retry Google Calendar synchronization.
$('sync-google').onclick = async () => {
    try {
        await api('/calendar/sync', {
            method: 'POST'
        });
        await calendarStatus();
        notice('Calendar synchronization queued.');
    }
    catch (error) {
        notice(error.message);
    }
};
