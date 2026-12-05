import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db.js';
const router = Router();
router.use(requireAuth);

// Retrieve the owned task and ask Gemini to generate a study plan.
router.post('/plan', async (req, res) => {
    const { task_id } = req.body || {};
    if (typeof task_id !== 'string')
        return res.status(400).json({
            error: 'task_id required'
        });
    const { rows } = await query('SELECT title,description,due_at,estimated_minutes,priority FROM tasks WHERE id=$1 AND user_id=$2', [task_id, req.user.id]);
    if (!rows.length)
        return res.status(404).json({
            error: 'Task not found'
        });
    if (!process.env.GEMINI_API_KEY)
        return res.status(503).json({
            error: 'Configure GEMINI_API_KEY to enable AI planning'
        });
    try {
        const prompt = `You are a student planner. Return ONLY valid JSON object with keys summary (string), priority_reason (string), subtasks (array of objects with title string and estimated_minutes integer). Avoid unsafe or personal assumptions. Plan for this task: ${JSON.stringify(rows[0])}`;
        const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST', headers: {
                'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY
            }, body: JSON.stringify({
                contents: [{
                        parts: [{
                                text: prompt
                            }]
                    }], generationConfig: {
                    responseMimeType: 'application/json'
                }
            }), signal: AbortSignal.timeout(25000)
        });
        if (!response.ok)
            return res.status(502).json({
                error: 'Gemini request failed', status: response.status
            });
        const data = await response.json();
        const raw = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('');
        if (!raw)
            return res.status(502).json({
                error: 'Gemini returned no plan'
            });
        const plan = JSON.parse(raw);
        res.json({
            task_id, plan
        });
    }
    catch (e) {
        console.error('AI plan failed', e.message);
        res.status(502).json({
            error: 'AI planning unavailable'
        });
    }
});
export default router;
